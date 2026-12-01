'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { rateLimit } = require('express-rate-limit');
const contentDisposition = require('content-disposition');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { normalizePhone } = require('./phone');
const { createMaterials } = require('./materials');

const COOKIE = 'sa_access';
// в браузере открываем только безопасные типы; остальное (html, svg, …) — только скачиванием
const VIEWABLE = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp']);

function humanSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} МБ`;
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function createApp({ config, db, telegram, materials, log = console }) {
  materials = materials || createMaterials({ dir: config.materialsDir, cacheDir: path.join(config.dataDir, 'cache'), title: config.folderTitle, log });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // Railway стоит за прокси: нужен реальный IP и req.secure

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '10kb' }));
  app.use(cookieParser());

  // ---------- helpers ----------
  const tokenFrom = (req) => req.cookies?.[COOKIE];
  const info = (token) => db.tokenInfo(token, config.accessDays);
  const hasAccess = (req) => info(tokenFrom(req)).valid;
  // id браузера (случайный, httpOnly) — чтобы повторная заявка возвращалась только тому, кто её создал
  const CLIENT = 'sa_cid';
  const clientId = (req, res) => {
    let c = req.cookies?.[CLIENT];
    if (typeof c !== 'string' || !/^[a-f0-9]{32}$/.test(c)) {
      c = crypto.randomBytes(16).toString('hex');
      res.cookie(CLIENT, c, { httpOnly: true, secure: req.secure, sameSite: 'lax', maxAge: 365 * 86400000, path: '/' });
    }
    return c;
  };
  // cookie живёт до конца срока доступа (или год, если срок не ограничен)
  const setAccessCookie = (req, res, token) => {
    const i = info(token);
    const maxAge = i.expiresAt ? Math.max(0, new Date(i.expiresAt).getTime() - Date.now()) : 365 * 86400000;
    res.cookie(COOKIE, token, { httpOnly: true, secure: req.secure, sameSite: 'lax', maxAge, path: '/' });
  };
  const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  };
  const bad = (res, code, error, status = 400) => res.status(status).json({ ok: false, code, error });

  const limiter = () =>
    rateLimit({
      windowMs: 10 * 60 * 1000,
      limit: config.orderRateLimit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (req, res) => bad(res, 'rate_limited', 'Тым көп сұрау. 10 минуттан кейін қайталап көріңіз.', 429),
    });

  // ---------- публичные данные ----------
  app.get('/api/config', noStore, (req, res) => {
    res.json({
      price: config.price,
      accessDays: config.accessDays,
      oldPrice: config.oldPrice > config.price ? config.oldPrice : 0,
      kaspiPhone: config.kaspiPhone,
      kaspiPhoneDisplay: config.kaspiPhoneDisplay,
      hasQr: fs.existsSync(config.kaspiQrPath),
      supportContact: config.supportContact,
    });
  });

  app.get('/api/materials', noStore, (req, res) => {
    const files = materials.list();
    const total = files.reduce((n, f) => n + f.size, 0);
    const paid = hasAccess(req);
    res.json({
      title: materials.title,
      count: files.length,
      size: files.length ? humanSize(total) : '',
      // названия и размеры подпапок видны всем (что внутри), названия файлов — только после оплаты
      folders: materials.folders().map((g) => ({
        id: g.id,
        name: g.name,
        count: g.count,
        size: humanSize(g.size),
        files: paid ? g.files.map((f) => ({ id: f.id, name: f.name, ext: f.ext, size: humanSize(f.size), view: VIEWABLE.has(f.ext) })) : [],
      })),
    });
  });

  // ---------- тизер папки (виден всем): названия файлов + маленькие превью первых страниц ----------
  const previewsDir = () => path.join(config.materialsDir, '.previews');
  function previewIndex() {
    try {
      return JSON.parse(fs.readFileSync(path.join(previewsDir(), 'index.json'), 'utf8'));
    } catch {
      return {};
    }
  }
  app.get('/api/teaser/:folderId', (req, res) => {
    const id = String(req.params.folderId);
    const g = /^[a-f0-9]{12}$/.test(id) ? materials.getFolder(id) : null;
    if (!g || !g.name) return bad(res, 'not_found', 'Папка табылмады', 404);
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      id: g.id,
      name: g.name,
      count: g.count,
      files: g.files.map((f) => ({ name: f.name, ext: f.ext })),
      previews: (previewIndex()[g.id] || []).map((p) => ({ url: `/api/preview/${p.img}`, kind: p.kind })),
    });
  });
  app.get('/api/preview/:img', (req, res) => {
    const img = String(req.params.img);
    if (!/^[a-f0-9]{12}-[1-9]\.jpg$/.test(img)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(previewsDir(), img), { dotfiles: 'allow' }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  app.get('/api/me', noStore, (req, res) => {
    const token = tokenFrom(req);
    const i = info(token);
    if (i.valid) return res.json({ access: true, expiresAt: i.expiresAt }); // сам токен в JS не отдаём — он только в httpOnly cookie
    res.json({ access: false, expired: !!i.expired, expiresAt: i.expiresAt || null });
  });

  // ---------- заявки ----------
  app.post('/api/orders', noStore, limiter(), async (req, res) => {
    const name = String(req.body?.name ?? '').trim().replace(/\s+/g, ' ');
    const phone = normalizePhone(req.body?.phone);
    if (name.length < 2 || name.length > 80) return bad(res, 'bad_name', 'Аты-жөніңізді жазыңыз');
    if (!phone) return bad(res, 'bad_phone', 'Телефон нөмірі қате. Үлгі: +7 (7XX) XXX-XX-XX');

    const { order, created } = db.createOrder({ name, phone, amount: config.price, ip: req.ip, client: clientId(req, res) });
    if (created) await telegram.notifyOrder(order);
    res.status(created ? 201 : 200).json({ ok: true, orderId: order.public_id, orderNo: order.id, status: order.status, existing: !created });
  });

  app.get('/api/orders/:id/status', noStore, (req, res) => {
    const order = db.getOrderByPublicId(String(req.params.id));
    if (!order) return bad(res, 'not_found', 'Өтінім табылмады', 404);
    const out = { ok: true, status: order.status, orderNo: order.id };
    if (order.status === 'paid') {
      const i = info(order.token);
      if (!i.valid) out.status = 'expired';
      else {
        setAccessCookie(req, res, order.token);
        out.expiresAt = i.expiresAt;
      }
    }
    res.json(out);
  });

  // ---------- восстановление доступа ----------
  app.post('/api/restore', noStore, limiter(), async (req, res) => {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) return bad(res, 'bad_phone', 'Телефон нөмірі қате. Үлгі: +7 (7XX) XXX-XX-XX');
    const { restore, created } = db.createRestore(phone, clientId(req, res));
    if (created) await telegram.notifyRestore(restore);
    res.status(created ? 201 : 200).json({ ok: true, restoreId: restore.public_id, requestNo: restore.id, status: restore.status });
  });

  app.get('/api/restore/:id/status', noStore, (req, res) => {
    const r = db.getRestoreByPublicId(String(req.params.id));
    if (!r) return bad(res, 'not_found', 'Сұрау табылмады', 404);
    // для фронта статусы одинаковые с заявками: pending / paid / rejected
    const status = r.status === 'approved' ? 'paid' : r.status;
    const out = { ok: true, status, requestNo: r.id };
    if (status === 'paid') {
      const i = info(r.token);
      if (!i.valid) out.status = 'expired';
      else {
        setAccessCookie(req, res, r.token);
        out.expiresAt = i.expiresAt;
      }
    }
    res.json(out);
  });

  // ---------- личная ссылка ----------
  app.get('/access/:token', noStore, (req, res) => {
    const token = String(req.params.token);
    const i = info(token);
    if (!i.valid) return res.redirect(302, i.expired ? '/?access=expired' : '/?access=bad');
    setAccessCookie(req, res, token);
    res.redirect(302, '/?access=ok');
  });

  // ---------- файлы (только через проверку токена) ----------
  function denied(req, res, intent) {
    res.status(401);
    if (req.accepts(['html', 'json']) === 'html') {
      const to = `/?pay=${intent}`;
      return res.type('html').send(
        `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${to}">` +
          `<p>Қолжетімділік жоқ. <a href="${to}">Төлем бетіне өту</a></p>`
      );
    }
    return res.json({ ok: false, code: 'unauthorized', error: 'Қолжетімділік жоқ' });
  }
  const notFound = (res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Файл табылмады' });
  function send(res, file, name, disposition) {
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', contentDisposition(name, { type: disposition }));
    res.sendFile(file, (err) => { // Content-Type — по расширению файла
      if (err && !res.headersSent) notFound(res);
    });
  }

  async function sendZip(req, res, next, folderId) {
    if (!hasAccess(req)) return denied(req, res, 'download');
    try {
      const z = await materials.zip(folderId);
      if (!z || !z.files.length) return notFound(res);
      send(res, z.path, z.name, 'attachment');
    } catch (e) {
      next(e);
    }
  }
  // вся папка одним ZIP
  app.get('/api/download/all', (req, res, next) => sendZip(req, res, next));
  // одна подпапка одним ZIP
  app.get('/api/download/folder/:folderId', (req, res, next) => {
    if (!/^[a-f0-9]{12}$/.test(req.params.folderId)) return notFound(res);
    sendZip(req, res, next, req.params.folderId);
  });

  // отдельные файлы: id только из списка файлов папки (белый список), никаких путей от пользователя
  function sendOne(disposition) {
    return (req, res) => {
      const f = /^[a-f0-9]{12}$/.test(req.params.fileId) ? materials.get(req.params.fileId) : null;
      if (!f) return notFound(res);
      if (!hasAccess(req)) return denied(req, res, 'view');
      send(res, f.path, f.name, disposition === 'inline' && VIEWABLE.has(f.ext) ? 'inline' : 'attachment');
    };
  }
  app.get('/api/download/:fileId', sendOne('attachment'));
  app.get('/api/view/:fileId', sendOne('inline'));

  // ---------- загрузка материалов на сервер (только с UPLOAD_TOKEN) ----------
  // tar-поток → временная папка → атомарная замена MATERIALS_DIR. См. scripts/upload-materials.sh
  let uploading = false;
  app.put('/admin/materials', async (req, res) => {
    const expected = config.uploadToken;
    const given = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const ok = expected.length >= 16 && given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) return res.status(404).type('text').send('Not found');
    if (uploading) return bad(res, 'busy', 'Загрузка уже идёт', 409);
    uploading = true;
    const dir = config.materialsDir;
    const tmp = `${dir}.incoming-${Date.now()}`;
    const old = `${dir}.old-${Date.now()}`;
    try {
      fs.mkdirSync(tmp, { recursive: true });
      await new Promise((resolve, reject) => {
        // GNU tar не распаковывает пути с «..» и абсолютные пути; владельца и права не переносим
        const t = spawn('tar', ['-x', '-f', '-', '-C', tmp, '--no-same-owner', '--no-same-permissions'], { stdio: ['pipe', 'ignore', 'pipe'] });
        let err = '';
        t.stderr.on('data', (d) => (err += d));
        t.on('error', reject);
        t.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar: ${code} ${err.slice(0, 300)}`))));
        req.on('aborted', () => t.kill());
        req.pipe(t.stdin);
      });
      if (fs.existsSync(dir)) fs.renameSync(dir, old);
      fs.renameSync(tmp, dir);
      fs.rmSync(old, { recursive: true, force: true });
      materials.refresh();
      const files = materials.list();
      const size = files.reduce((n, f) => n + f.size, 0);
      log.info?.(`[materials] загружено: ${files.length} файл(ов), ${humanSize(size)}`);
      materials.warm(); // собрать архив в фоне
      res.json({ ok: true, files: files.length, size: humanSize(size), folders: materials.folders().map((g) => `${g.name || '(корень)'}: ${g.count}`) });
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      log.error?.('[materials] загрузка не удалась:', e.message);
      res.status(500).json({ ok: false, error: e.message });
    } finally {
      uploading = false;
    }
  });

  // ---------- статика (только public/) ----------
  app.use(express.static(config.publicDir, { index: 'index.html', extensions: false }));

  app.use('/api', (req, res) => bad(res, 'not_found', 'Not found', 404));
  app.use((req, res) => res.status(404).type('text').send('Not found'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return bad(res, 'bad_json', 'Bad JSON');
    if (err.type === 'entity.too.large') return bad(res, 'too_large', 'Too large', 413);
    log.error('[http]', err);
    res.status(500).json({ ok: false, code: 'server_error', error: 'Сервер қатесі' });
  });

  return app;
}

module.exports = { createApp, COOKIE };
