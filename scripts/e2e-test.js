'use strict';
/**
 * Локальная проверка всего сценария без настоящего Telegram:
 * API Telegram подменяется, нажатия кнопок имитируются через bot.handleUpdate().
 * Запуск: npm test
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const crypto = require('crypto');
const { loadConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { createTelegram } = require('../src/telegram');
const { createApp, COOKIE } = require('../src/app');

const ADMIN = '111111';
const STRANGER = '222222';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seminar-e2e-'));
// папка с материалами для теста: 5 демо-PDF
const matDir = path.join(dataDir, 'materials');
fs.mkdirSync(matDir);
// структура как у настоящей папки: файлы в корне + подпапка
const SUB = 'Слайдтар';
fs.mkdirSync(path.join(matDir, SUB));
for (const f of fs.readdirSync(path.join(__dirname, 'fixtures'))) {
  const inSub = ['kiberbulling.pdf', 'trening.pdf', 'zhadnama.pdf'].includes(f);
  fs.copyFileSync(path.join(__dirname, 'fixtures', f), path.join(matDir, inSub ? SUB : '', f));
}
fs.writeFileSync(path.join(matDir, SUB, 'evil.html'), '<script>alert(1)</script>'); // html нельзя открывать inline
fs.writeFileSync(path.join(matDir, '.DS_Store'), 'junk'); // скрытые файлы не должны попадать в список
fs.writeFileSync(path.join(matDir, SUB, '.DS_Store'), 'junk');
const fid = (name) => crypto.createHash('sha1').update(name).digest('hex').slice(0, 12);
const BAY = fid('bayandama.pdf'), BAG = fid('baghdarlama.pdf');

const config = loadConfig({
  BOT_TOKEN: '123:TEST',
  ADMIN_CHAT_ID: ADMIN,
  KASPI_PHONE: '87001234567',
  PRICE: '666',
  DATA_DIR: dataDir,
  SITE_URL: '',
  ORDER_RATE_LIMIT: '1000', // лимит проверяется отдельно в конце
  MATERIALS_DIR: matDir,
});
const db = openDb(config.dataDir);

// --- фейковый Telegram API ---
const calls = [];
let msgId = 100;
const telegram = createTelegram({
  config,
  db,
  botOptions: { botInfo: { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false } },
  log: { info() {}, warn() {}, error: console.error },
});
telegram.bot.api.config.use(async (prev, method, payload) => {
  calls.push({ method, payload });
  const chat = { id: Number(payload.chat_id || ADMIN), type: 'private' };
  const result = method === 'sendMessage' ? { message_id: ++msgId, date: 0, chat, text: payload.text } : true;
  return { ok: true, result };
});
const lastCall = (m) => [...calls].reverse().find((c) => c.method === m);

let upd = 1;
const press = (from, data, message_id = msgId) =>
  telegram.bot.handleUpdate({
    update_id: upd++,
    callback_query: {
      id: String(upd), from: { id: Number(from), is_bot: false, first_name: 'X' }, chat_instance: 'c', data,
      message: { message_id, date: 0, chat: { id: Number(from), type: 'private' }, text: '...' },
    },
  });
const command = (from, cmd) =>
  telegram.bot.handleUpdate({
    update_id: upd++,
    message: { message_id: upd, date: 0, chat: { id: Number(from), type: 'private' }, from: { id: Number(from), is_bot: false, first_name: 'X' }, text: cmd, entities: [{ type: 'bot_command', offset: 0, length: cmd.length }] },
  });

// --- HTTP-клиент с куками ---
let base;
function client() {
  const jar = {};
  return {
    jar,
    async req(p, opt = {}) {
      const headers = { ...(opt.headers || {}) };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) headers.cookie = cookie;
      if (opt.json) { headers['content-type'] = 'application/json'; opt.body = JSON.stringify(opt.json); }
      const r = await fetch(base + p, { method: opt.method || 'GET', headers, body: opt.body, redirect: 'manual' });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
      return r;
    },
  };
}

let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log('  ✓', name);
}

(async () => {
  const app = createApp({ config, db, telegram, log: { error: console.error } });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  console.log(`E2E: ${base}  (DATA_DIR=${dataDir})\n`);

  const user = client();
  const anon = client();
  let order;

  try {
    await step('главная и список материалов отдаются', async () => {
      const r = await user.req('/');
      assert.equal(r.status, 200);
      assert.match(await r.text(), /Ару Базарбаевнаның материалдары/);
      const m = await (await user.req('/api/materials')).json();
      assert.equal(m.count, 6);
      assert.equal(m.title, 'Семинар материалдары');
      assert.match(m.size, /КБ/);
      // без оплаты видно только подпапки и их размер, но не файлы
      assert.deepEqual(m.folders.map((g) => [g.name, g.count, g.files.length]), [[SUB, 4, 0], ['', 2, 0]]);
      const c = await (await user.req('/api/config')).json();
      assert.equal(c.price, 666);
      assert.equal(c.kaspiPhoneDisplay, '+7 (700) 123-45-67');
      assert.equal(c.hasQr, fs.existsSync(config.kaspiQrPath));
    });

    await step('без токена файлы недоступны (download/view → 401, прямые пути → 404)', async () => {
      assert.equal((await anon.req('/api/download/all')).status, 401);
      assert.equal((await anon.req(`/api/download/${BAY}`)).status, 401);
      assert.equal((await anon.req(`/api/view/${BAY}`)).status, 401);
      const html = await anon.req('/api/download/all', { headers: { accept: 'text/html' } });
      assert.equal(html.status, 401);
      assert.match(await html.text(), /\/\?pay=download/);
      for (const p of ['/files/bayandama.pdf', '/private/bayandama.pdf', '/bayandama.pdf', '/materials.json', '/package.json', '/.env', '/data/seminar.db', '/private/materials/bayandama.pdf', '/materials/bayandama.pdf'])
        assert.equal((await anon.req(p)).status, 404, p);
      // поддельный токен
      const fake = client();
      fake.jar[COOKIE] = 'a'.repeat(64);
      assert.equal((await fake.req('/api/download/all')).status, 401);
      assert.equal((await (await fake.req('/api/me')).json()).access, false);
    });

    await step('path traversal не проходит', async () => {
      for (const p of ['/api/download/..%2F..%2Fpackage.json', '/api/download/..%2Fprivate%2Fbayandama.pdf', '/api/download/bayandama.pdf', '/api/view/%2E%2E%2F.env', '/api/download/' + fid('.DS_Store')])
        assert.ok([401, 404].includes((await anon.req(p)).status), p);
    });

    await step('валидация заявки', async () => {
      let r = await user.req('/api/orders', { method: 'POST', json: { name: 'А', phone: '+77011234567' } });
      assert.equal(r.status, 400);
      r = await user.req('/api/orders', { method: 'POST', json: { name: 'Айгүл', phone: '+7 (601) 123-45-67' } });
      assert.equal((await r.json()).code, 'bad_phone');
      r = await user.req('/api/orders', { method: 'POST', json: { name: 'Айгүл', phone: '12345' } });
      assert.equal(r.status, 400);
    });

    await step('создание заявки → уведомление админу с кнопками', async () => {
      const r = await user.req('/api/orders', { method: 'POST', json: { name: 'Айгүл <b>Серікова</b>', phone: '8 701 123 45 67' } });
      assert.equal(r.status, 201);
      order = await r.json();
      assert.match(order.orderId, /^[a-f0-9]{32}$/);
      const msg = lastCall('sendMessage');
      assert.equal(String(msg.payload.chat_id), ADMIN);
      assert.match(msg.payload.text, new RegExp(`#${order.orderNo}`));
      assert.match(msg.payload.text, /Айгүл &lt;b&gt;Серікова&lt;\/b&gt;/); // HTML экранирован
      assert.match(msg.payload.text, /\+7 \(701\) 123-45-67/);
      assert.match(msg.payload.text, /666 ₸/);
      const btns = msg.payload.reply_markup.inline_keyboard.flat();
      assert.deepEqual(btns.map((b) => b.text), ['✅ Растау', '❌ Бас тарту']);
      assert.deepEqual(btns.map((b) => b.callback_data), [`ok:${order.orderNo}`, `no:${order.orderNo}`]);
    });

    await step('доставленная заявка помечена; досылка не шлёт её повторно, а недоставленную — шлёт', async () => {
      assert.ok(db.getOrder(order.orderNo).notified_at);
      assert.equal(await telegram.flushUnnotified(), 0);
      const { order: lost } = db.createOrder({ name: 'Потерянная', phone: '+77780001111', amount: 666, ip: 'x' }); // как будто админ не был настроен
      const before = calls.length;
      assert.equal(await telegram.flushUnnotified(), 1);
      assert.match(calls.slice(before).find((c) => c.method === 'sendMessage').payload.text, new RegExp(`#${lost.id}`));
      assert.equal(await telegram.flushUnnotified(), 0);
      db.rejectOrder(lost.id);
    });

    await step('дубль по тому же телефону возвращает ту же заявку, без нового сообщения', async () => {
      const n = calls.filter((c) => c.method === 'sendMessage').length;
      const r = await user.req('/api/orders', { method: 'POST', json: { name: 'Айгүл', phone: '+77011234567' } });
      const d = await r.json();
      assert.equal(d.orderId, order.orderId);
      assert.equal(d.existing, true);
      assert.equal(calls.filter((c) => c.method === 'sendMessage').length, n);
      // чужой браузер с тем же номером НЕ получает чужую заявку (иначе доступ можно было бы «подцепить»)
      const stranger = await (await client().req('/api/orders', { method: 'POST', json: { name: 'Чужой', phone: '+77011234567' } })).json();
      assert.notEqual(stranger.orderId, order.orderId);
      db.rejectOrder(stranger.orderNo);
    });

    await step('статус pending, cookie не выдаётся', async () => {
      const d = await (await user.req(`/api/orders/${order.orderId}/status`)).json();
      assert.equal(d.status, 'pending');
      assert.equal(user.jar[COOKIE], undefined);
      assert.equal((await user.req('/api/orders/nonexistent/status')).status, 404);
    });

    await step('чужой человек нажимает кнопку → «Рұқсат жоқ», статус не меняется', async () => {
      await press(STRANGER, `ok:${order.orderNo}`);
      const a = lastCall('answerCallbackQuery');
      assert.equal(a.payload.text, 'Рұқсат жоқ');
      assert.equal(db.getOrder(order.orderNo).status, 'pending');
      await command(STRANGER, '/stats');
      assert.equal(lastCall('sendMessage').payload.text, 'Рұқсат жоқ');
    });

    await step('админ нажимает «✅ Растау» → сообщение отредактировано, кнопки убраны', async () => {
      await press(ADMIN, `ok:${order.orderNo}`);
      assert.equal(lastCall('answerCallbackQuery').payload.text, 'Расталды ✅');
      const e = lastCall('editMessageText');
      assert.match(e.payload.text, /Расталды ✅ \(\d\d\.\d\d\.\d{4} \d\d:\d\d\)/);
      assert.equal(e.payload.reply_markup, undefined);
      assert.equal(db.getOrder(order.orderNo).status, 'paid');
    });

    await step('повторное нажатие не меняет решение', async () => {
      await press(ADMIN, `no:${order.orderNo}`);
      assert.equal(lastCall('answerCallbackQuery').payload.text, 'Бұл өтінім бұрын өңделген');
      assert.equal(db.getOrder(order.orderNo).status, 'paid');
    });

    let link;
    await step('опрос статуса → paid, httpOnly cookie на год + личная ссылка', async () => {
      const r = await user.req(`/api/orders/${order.orderId}/status`);
      const d = await r.json();
      assert.equal(d.status, 'paid');
      const sc = r.headers.getSetCookie().find((c) => c.startsWith(COOKIE + '='));
      assert.ok(sc, 'cookie set');
      assert.match(sc, /HttpOnly/i);
      assert.match(sc, /SameSite=Lax/i);
      assert.match(sc, /Max-Age=25919\d\d|Max-Age=2592000/); // 30 дней
      assert.match(user.jar[COOKIE], /^[a-f0-9]{64}$/);
      assert.equal(d.link, undefined, 'токен не должен попадать в JSON');
      assert.ok(!JSON.stringify(await (await user.req('/api/me')).json()).includes(user.jar[COOKIE]));
      link = `${base}/access/${user.jar[COOKIE]}`;
      const me = await (await user.req('/api/me')).json();
      assert.equal(me.access, true);
    });

    await step('после оплаты: подпапки с файлами, ZIP всей папки и подпапки, отдельный файл, просмотр', async () => {
      const m = await (await user.req('/api/materials')).json();
      const sub = m.folders.find((g) => g.name === SUB);
      const root = m.folders.find((g) => g.name === '');
      assert.deepEqual(sub.files.map((f) => f.name), ['evil.html', 'kiberbulling.pdf', 'trening.pdf', 'zhadnama.pdf']);
      assert.deepEqual(root.files.map((f) => f.name), ['baghdarlama.pdf', 'bayandama.pdf']);
      assert.equal(sub.files.find((f) => f.name === 'evil.html').view, false);
      assert.equal(root.files[0].view, true);

      const z = await user.req('/api/download/all');
      assert.equal(z.status, 200);
      assert.match(z.headers.get('content-type'), /application\/zip/);
      assert.match(z.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8''%D0%A1%D0%B5%D0%BC/); // «Семинар материалдары.zip»
      const zip = Buffer.from(await z.arrayBuffer());
      assert.equal(zip.subarray(0, 4).toString('hex'), '504b0304');
      for (const f of root.files) assert.ok(zip.includes(Buffer.from(`Семинар материалдары/${f.name}`)), f.name);
      for (const f of sub.files) assert.ok(zip.includes(Buffer.from(`Семинар материалдары/${SUB}/${f.name}`)), f.name);
      assert.ok(!zip.includes(Buffer.from('.DS_Store')));
      const z2 = await user.req('/api/download/all'); // второй раз — из кеша, тот же архив
      assert.deepEqual(Buffer.from(await z2.arrayBuffer()), zip);

      // ZIP одной подпапки
      assert.equal((await anon.req(`/api/download/folder/${sub.id}`)).status, 401);
      const zs = await user.req(`/api/download/folder/${sub.id}`);
      assert.equal(zs.status, 200);
      assert.match(zs.headers.get('content-disposition'), /filename\*=UTF-8''%D0%A1%D0%BB%D0%B0%D0%B9%D0%B4/); // «Слайдтар.zip»
      const zsb = Buffer.from(await zs.arrayBuffer());
      assert.ok(zsb.includes(Buffer.from(`${SUB}/trening.pdf`)));
      assert.ok(!zsb.includes(Buffer.from('bayandama.pdf')));
      assert.equal((await user.req('/api/download/folder/0123456789ab')).status, 404);
      assert.equal((await user.req('/api/download/folder/..%2F..')).status, 404);

      // html не открывается в браузере, только скачивается
      const evil = await user.req(`/api/view/${fid(SUB + '/evil.html')}`);
      assert.equal(evil.status, 200);
      assert.match(evil.headers.get('content-disposition'), /^attachment;/);

      const r = await user.req(`/api/download/${BAY}`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-disposition'), /^attachment; filename="bayandama\.pdf"/);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), fs.readFileSync(path.join(matDir, 'bayandama.pdf')));
      const v = await user.req(`/api/view/${BAG}`);
      assert.equal(v.status, 200);
      assert.match(v.headers.get('content-disposition'), /^inline;/);
      assert.match(v.headers.get('content-type'), /application\/pdf/);
      assert.equal((await user.req('/api/download/../package.json')).status, 404);
      assert.equal((await user.req('/api/download/nope')).status, 404);
      assert.equal((await user.req('/api/download/0123456789ab')).status, 404);
    });

    await step('личная ссылка /access/<токен> открывает доступ на другом устройстве', async () => {
      const other = client();
      const r = await other.req(new URL(link).pathname);
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), '/?access=ok');
      assert.equal((await other.req('/api/download/all')).status, 200);
      const bad = await client().req('/access/' + 'b'.repeat(64));
      assert.equal(bad.headers.get('location'), '/?access=bad');
    });

    await step('доступ на 30 дней: дата окончания видна; после 30 дней файлы и ссылка закрываются', async () => {
      const me = await (await user.req('/api/me')).json();
      const days = (new Date(me.expiresAt) - Date.now()) / 86400000;
      assert.ok(days > 29.9 && days <= 30, String(days));
      const o = db.getOrder(order.orderNo);
      const back = (iso) => db.raw.prepare('UPDATE orders SET confirmed_at = ? WHERE id = ?').run(iso, o.id);
      back(new Date(Date.now() - 31 * 86400000).toISOString()); // «прошёл месяц»
      try {
        const m2 = await (await user.req('/api/me')).json();
        assert.equal(m2.access, false);
        assert.equal(m2.expired, true);
        assert.equal((await user.req('/api/download/all')).status, 401);
        const r = await client().req('/access/' + user.jar[COOKIE]);
        assert.equal(r.headers.get('location'), '/?access=expired');
        assert.equal((await (await user.req(`/api/orders/${order.orderId}/status`)).json()).status, 'expired');
      } finally {
        back(o.confirmed_at);
      }
      assert.equal((await user.req('/api/download/all')).status, 200);
    });

    await step('отклонение заявки: «❌ Бас тарту» → rejected, без доступа', async () => {
      const c2 = client();
      const o = await (await c2.req('/api/orders', { method: 'POST', json: { name: 'Ерлан', phone: '+7 (777) 000-11-22' } })).json();
      await press(ADMIN, `no:${o.orderNo}`);
      assert.match(lastCall('editMessageText').payload.text, /Бас тартылды ❌/);
      const d = await (await c2.req(`/api/orders/${o.orderId}/status`)).json();
      assert.equal(d.status, 'rejected');
      assert.equal(c2.jar[COOKIE], undefined);
      assert.equal((await c2.req('/api/download/all')).status, 401);
    });

    await step('восстановление «Бұрын төледім» → кнопка «Қолжетімділікті қайтару» → доступ с тем же токеном', async () => {
      const fresh = client();
      const r = await fresh.req('/api/restore', { method: 'POST', json: { phone: '+77011234567' } });
      assert.equal(r.status, 201);
      const rs = await r.json();
      const msg = lastCall('sendMessage');
      assert.match(msg.payload.text, /расталған төлем бар: #/);
      assert.deepEqual(msg.payload.reply_markup.inline_keyboard.flat().map((b) => b.text), ['🔓 Қолжетімділікті қайтару', '❌ Бас тарту']);
      assert.equal((await (await fresh.req(`/api/restore/${rs.restoreId}/status`)).json()).status, 'pending');
      await press(ADMIN, `rok:${rs.requestNo}`);
      assert.match(lastCall('editMessageText').payload.text, /Қолжетімділік қайтарылды ✅/);
      const d = await (await fresh.req(`/api/restore/${rs.restoreId}/status`)).json();
      assert.equal(d.status, 'paid');
      assert.equal(fresh.jar[COOKIE], user.jar[COOKIE]);
      assert.equal((await fresh.req(`/api/download/${fid(SUB + '/trening.pdf')}`)).status, 200);
    });

    await step('восстановление по номеру без оплаты: админ видит предупреждение, может отклонить', async () => {
      const c3 = client();
      const rs = await (await c3.req('/api/restore', { method: 'POST', json: { phone: '+77050000000' } })).json();
      assert.match(lastCall('sendMessage').payload.text, /расталған төлем табылмады/);
      await press(ADMIN, `rno:${rs.requestNo}`);
      assert.equal((await (await c3.req(`/api/restore/${rs.restoreId}/status`)).json()).status, 'rejected');
    });

    await step('команды админа: /start, /orders, /pending, /stats', async () => {
      await command(STRANGER, '/start');
      assert.match(lastCall('sendMessage').payload.text, new RegExp(STRANGER));
      await command(ADMIN, '/orders');
      assert.match(lastCall('sendMessage').payload.text, /Соңғы 10 өтінім/);
      await command(ADMIN, '/stats');
      const st = lastCall('sendMessage').payload.text;
      assert.match(st, /Бүгін: 1 төлем · 666 ₸/);
      assert.match(st, /Барлығы: 1 төлем · 666 ₸/);
      await (client()).req('/api/orders', { method: 'POST', json: { name: 'Болат', phone: '+77470001122' } });
      const before = calls.length;
      await command(ADMIN, '/pending');
      const sent = calls.slice(before).filter((c) => c.method === 'sendMessage');
      assert.match(sent[0].payload.text, /Расталмаған өтінімдер: 1/);
      assert.ok(sent[1].payload.reply_markup.inline_keyboard);
    });

    await step('rate limit: не больше 5 заявок за 10 минут с одного IP', async () => {
      const app2 = createApp({ config: { ...config, orderRateLimit: 5 }, db, telegram, log: { error: console.error } });
      const s2 = app2.listen(0);
      await new Promise((r) => s2.once('listening', r));
      const u = `http://127.0.0.1:${s2.address().port}/api/orders`;
      const codes = [];
      for (let i = 0; i < 6; i++) {
        const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Спам', phone: '+7700999887' + i }) });
        codes.push(r.status);
      }
      s2.close();
      assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
    });

    await step('боевая папка private/materials: ZIP и файлы скачиваются после оплаты', async () => {
      const real = loadConfig({ DATA_DIR: dataDir, BOT_TOKEN: '', MATERIALS_DIR: '' });
      const app3 = createApp({ config: real, db, telegram, log: { error: console.error, info() {} } });
      const s3 = app3.listen(0);
      await new Promise((r) => s3.once('listening', r));
      const b = `http://127.0.0.1:${s3.address().port}`;
      const auth = { headers: { cookie: `${COOKIE}=${user.jar[COOKIE]}` } };
      try {
        const m = await (await fetch(b + '/api/materials', auth)).json();
        console.log(`      «${m.title}»: ${m.count} файл · ${m.size}`);
        for (const g of m.folders) console.log(`        ${g.name || '(корень)'}: ${g.count} файл · ${g.size}`);
        assert.equal((await fetch(`${b}/api/download/all`)).status, 401);
        // по одному файлу из каждой подпапки (без скачивания всех 485 МБ)
        for (const g of m.folders) {
          const f = [...g.files].sort((x, y) => parseFloat(x.size) - parseFloat(y.size))[0];
          const r = await fetch(`${b}/api/download/${f.id}`, auth);
          assert.equal(r.status, 200, f.name);
          await r.arrayBuffer();
        }
        // ZIP самой маленькой подпапки
        const small = m.folders.filter((g) => g.name).sort((x, y) => x.count - y.count)[0];
        const zr = await fetch(`${b}/api/download/folder/${small.id}`, auth);
        assert.equal(zr.status, 200);
        const zb = Buffer.from(await zr.arrayBuffer());
        assert.equal(zb.subarray(0, 4).toString('hex'), '504b0304');
        console.log(`      ZIP «${small.name}»: ${(zb.length / 1048576).toFixed(1)} МБ`);
      } finally {
        s3.close();
      }
    });

    await step('загрузка материалов: без токена/с чужим — 404, с UPLOAD_TOKEN — папка заменяется', async () => {
      const { execFileSync } = require('child_process');
      const upDir = path.join(dataDir, 'uploaded');
      const TOKEN = 'u'.repeat(40);
      const app4 = createApp({ config: { ...config, materialsDir: upDir, uploadToken: TOKEN }, db, telegram, log: { error: console.error, info() {} } });
      const s4 = app4.listen(0);
      await new Promise((r) => s4.once('listening', r));
      const b = `http://127.0.0.1:${s4.address().port}`;
      const tar = execFileSync('tar', ['-cf', '-', '-C', matDir, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
      const put = (auth) => fetch(`${b}/admin/materials`, { method: 'PUT', headers: auth ? { authorization: auth } : {}, body: tar });
      try {
        assert.equal((await put()).status, 404);
        assert.equal((await put('Bearer ' + 'x'.repeat(40))).status, 404);
        assert.equal((await fetch(`${b}/api/materials`).then((r) => r.json())).count, 0);
        const r = await put('Bearer ' + TOKEN);
        const d = await r.json();
        assert.equal(r.status, 200, JSON.stringify(d));
        assert.equal(d.files, 6);
        const m = await fetch(`${b}/api/materials`).then((x) => x.json());
        assert.equal(m.count, 6);
        assert.deepEqual(m.folders.map((g) => g.name), [SUB, '']);
        // повторная загрузка заменяет содержимое целиком
        assert.equal((await put('Bearer ' + TOKEN)).status, 200);
        assert.equal(fs.readdirSync(dataDir).filter((n) => n.startsWith('uploaded.')).length, 0); // временных папок не осталось
      } finally {
        s4.close();
      }
    });

    await step('тизер папки: названия файлов и превью видны без оплаты, пути — только по шаблону', async () => {
      const m = await (await anon.req('/api/materials')).json();
      const sub = m.folders.find((g) => g.name === SUB);
      fs.mkdirSync(path.join(matDir, '.previews'), { recursive: true });
      fs.writeFileSync(path.join(matDir, '.previews', `${sub.id}-1.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(path.join(matDir, '.previews', 'index.json'), JSON.stringify({ [sub.id]: [{ img: `${sub.id}-1.jpg`, kind: 'pdf' }] }));
      const t = await (await anon.req(`/api/teaser/${sub.id}`)).json();
      assert.equal(t.name, SUB);
      assert.equal(t.count, 4);
      assert.deepEqual(t.files.map((f) => f.name).sort(), ['evil.html', 'kiberbulling.pdf', 'trening.pdf', 'zhadnama.pdf']);
      assert.ok(!('id' in t.files[0]), 'id файлов в тизере не выдаём');
      assert.equal(t.previews.length, 1);
      const img = await anon.req(t.previews[0].url);
      assert.equal(img.status, 200);
      assert.match(img.headers.get('content-type'), /image\/jpeg/);
      for (const bad of ['/api/preview/index.json', '/api/preview/..%2F..%2F.env', `/api/preview/${sub.id}-1.png`, '/api/teaser/root', '/api/teaser/0123456789ab'])
        assert.equal((await anon.req(bad)).status, 404, bad);
      // скрытая папка .previews не попадает в материалы
      assert.equal((await (await anon.req('/api/materials')).json()).count, 6);
    });

    await step('ежедневная сводка в Telegram: один раз в день, без дублей', async () => {
      const tg2 = createTelegram({ config: { ...config, summaryTime: '00:00' }, db, botOptions: { botInfo: { id: 1, is_bot: true, first_name: 'T', username: 't_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false } }, log: { info() {}, warn() {}, error: console.error } });
      const sent = [];
      tg2.bot.api.config.use(async (prev, method, payload) => { sent.push(payload); return { ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } }; });
      db.setMeta('summary_sent', '');
      assert.equal(await tg2.maybeSendSummary(), true);
      assert.match(sent[0].text, /Бүгін: \d+ төлем · [\d ]+ ₸/);
      assert.equal(await tg2.maybeSendSummary(), false);
      assert.equal(sent.length, 1);
      await command(ADMIN, '/summary');
      assert.match(lastCall('sendMessage').payload.text, /Бүгін:/);
    });

    await step('/reset: чужому — «Рұқсат жоқ»; админ подтверждает → всё стёрто, доступ по старому токену закрыт', async () => {
      await command(STRANGER, '/reset');
      assert.equal(lastCall('sendMessage').payload.text, 'Рұқсат жоқ');
      await press(STRANGER, 'reset:yes');
      assert.ok(db.recentOrders(1).length);
      await command(ADMIN, '/reset');
      assert.deepEqual(lastCall('sendMessage').payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['reset:yes', 'reset:no']);
      await press(ADMIN, 'reset:no');
      assert.ok(db.recentOrders(1).length);
      assert.equal((await user.req('/api/download/all')).status, 200);
      await press(ADMIN, 'reset:yes');
      assert.match(lastCall('editMessageText').payload.text, /Барлығы өшірілді/);
      assert.equal(db.recentOrders(10).length, 0);
      assert.equal((await user.req('/api/download/all')).status, 401);
      assert.equal((await (await user.req('/api/me')).json()).access, false);
      assert.equal((await user.req(`/api/orders/${order.orderId}/status`)).status, 404);
      const fresh = await (await client().req('/api/orders', { method: 'POST', json: { name: 'Жаңа', phone: '+77011234567' } })).json();
      assert.equal(fresh.orderNo, 1); // нумерация с начала
    });

    console.log(`\nВсе проверки пройдены: ${passed}`);
  } catch (e) {
    console.error('\n✗ ОШИБКА:', e.message);
    process.exitCode = 1;
  } finally {
    server.close();
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})();
