'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');
const hid = (s) => sha1(s).slice(0, 12);
const SKIP = (n) => n.startsWith('.') || n.startsWith('~$') || n === 'Thumbs.db' || n === 'desktop.ini' || n === '__MACOSX';
const MAX_DEPTH = 4;
const sortKk = (a, b) => a.localeCompare(b, 'ru', { numeric: true });

/**
 * Папка с материалами (MATERIALS_DIR, по умолчанию private/materials), можно с подпапками.
 * Белый список строится сканированием папки — путей от пользователя нет.
 * ZIP всей папки и каждой подпапки собираются автоматически и кешируются, пока файлы не поменяются.
 */
function createMaterials({ dir, cacheDir, title, log = console }) {
  fs.mkdirSync(cacheDir, { recursive: true });

  let cache = { at: 0, files: [] };
  function scan() {
    const out = [];
    (function walk(abs, rel, depth) {
      let entries;
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of entries) {
        if (SKIP(d.name)) continue;
        const name = d.name.normalize('NFC'); // macOS хранит имена в NFD
        const p = path.join(abs, d.name);
        const r = rel ? `${rel}/${name}` : name;
        if (d.isDirectory() && depth < MAX_DEPTH) walk(p, r, depth + 1);
        else if (d.isFile()) {
          const st = fs.statSync(p);
          const folder = r.includes('/') ? r.slice(0, r.indexOf('/')) : '';
          out.push({ id: hid(r), rel: r, name, folder, path: p, size: st.size, mtime: st.mtimeMs, ext: path.extname(name).slice(1).toLowerCase() });
        }
      }
    })(dir, '', 0);
    return out.sort((a, b) => sortKk(a.rel, b.rel));
  }
  // сканирование не чаще раза в 5 секунд
  function list() {
    if (Date.now() - cache.at > 5000) cache = { at: Date.now(), files: scan() };
    return cache.files;
  }

  /** Подпапки верхнего уровня (файлы в корне — в группе с пустым именем). */
  function folders() {
    const map = new Map();
    for (const f of list()) {
      if (!map.has(f.folder)) map.set(f.folder, { id: f.folder ? hid('dir:' + f.folder) : 'root', name: f.folder, count: 0, size: 0, files: [] });
      const g = map.get(f.folder);
      g.count++;
      g.size += f.size;
      g.files.push(f);
    }
    return [...map.values()].sort((a, b) => (a.name === '' ? 1 : b.name === '' ? -1 : sortKk(a.name, b.name)));
  }

  const get = (id) => list().find((f) => f.id === id);
  const refresh = () => {
    cache = { at: 0, files: [] };
  };
  const getFolder = (id) => folders().find((g) => g.id === id);

  const building = new Map();
  /** ZIP всей папки (folderId не задан) или одной подпапки. */
  async function zip(folderId) {
    const g = folderId ? getFolder(folderId) : null;
    if (folderId && !g) return null;
    const files = g ? g.files : list();
    const root = g ? g.name || title : title;
    const sig = sha1(`${root}|` + files.map((f) => `${f.rel}:${f.size}:${f.mtime}`).join('|')).slice(0, 16);
    const key = g ? g.id : 'all';
    const out = path.join(cacheDir, `zip-${key}-${sig}.zip`);
    const result = { path: out, files, name: `${root}.zip` };
    if (fs.existsSync(out)) return result;
    if (!building.has(out)) {
      building.set(
        out,
        (async () => {
          const t0 = Date.now();
          const tmp = `${out}.${process.pid}.tmp`;
          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(tmp);
            // store: pptx/docx/pdf/jpeg уже сжаты — без повторного сжатия архив собирается в разы быстрее
            const a = archiver('zip', { store: true });
            ws.on('close', resolve);
            a.on('error', reject);
            ws.on('error', reject);
            a.pipe(ws);
            for (const f of files) a.file(f.path, { name: `${root}/${g ? f.rel.slice(g.name.length + 1) || f.name : f.rel}` });
            a.finalize();
          });
          fs.renameSync(tmp, out);
          for (const n of fs.readdirSync(cacheDir)) {
            if (n.startsWith(`zip-${key}-`) && path.join(cacheDir, n) !== out) fs.rmSync(path.join(cacheDir, n), { force: true });
          }
          log.info?.(`[materials] архив «${root}.zip»: ${files.length} файл(ов), ${(fs.statSync(out).size / 1048576).toFixed(1)} МБ, ${Date.now() - t0} мс`);
        })().finally(() => building.delete(out))
      );
    }
    await building.get(out);
    return result;
  }

  /** Собрать архивы заранее (в фоне при старте), чтобы первое скачивание было мгновенным. */
  async function warm() {
    try {
      await zip(); // весь архив
      for (const g of folders()) if (g.name) await zip(g.id); // и каждая папка отдельно
    } catch (e) {
      log.error?.('[materials] не удалось собрать архивы:', e.message);
    }
  }

  return { title, dir, list, folders, get, getFolder, zip, warm, refresh };
}

module.exports = { createMaterials };
