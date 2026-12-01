'use strict';
/**
 * Превью для тизера: первые страницы 2–3 документов каждой папки, уменьшенные до ~200 px
 * (текст не прочитать — это «размытый» показ того, что внутри).
 * Результат: private/materials/.previews/<folderId>-<n>.jpg + index.json
 *
 * Нужен macOS: PDF рендерит встроенный `sips`, Word/PowerPoint — LibreOffice (если установлен).
 * Запуск: node scripts/make-previews.js   (scripts/upload-materials.sh вызывает его сам)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'private', 'materials');
const OUT = path.join(DIR, '.previews');
const SOFFICE = ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/usr/bin/soffice', '/usr/local/bin/soffice'].find((p) => fs.existsSync(p));
const PER_FOLDER = 3;
const SIZE = 200; // px по большей стороне — текст нечитаем

const hid = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const rank = (ext) => ({ pptx: 0, ppt: 1, pdf: 2, docx: 3, doc: 4 })[ext] ?? 9;
const SKIP = (n) => n.startsWith('.') || n.startsWith('~$');

if (!fs.existsSync(DIR)) {
  console.error('Нет папки private/materials');
  process.exit(1);
}
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-'));
const profile = `file://${path.join(tmp, 'lo-profile')}`;

function render(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const base = path.join(tmp, crypto.randomBytes(6).toString('hex'));
  try {
    if (ext === 'pdf') {
      execFileSync('sips', ['-s', 'format', 'png', file, '--out', base + '.png'], { stdio: 'ignore', timeout: 60000 });
      return fs.existsSync(base + '.png') ? base + '.png' : null;
    }
    if (!SOFFICE) return null;
    const outDir = base + '-lo';
    fs.mkdirSync(outDir);
    execFileSync(SOFFICE, ['--headless', '--norestore', `-env:UserInstallation=${profile}`, '--convert-to', 'png', '--outdir', outDir, file], { stdio: 'ignore', timeout: 120000 });
    const png = fs.readdirSync(outDir).find((n) => n.endsWith('.png'));
    return png ? path.join(outDir, png) : null;
  } catch {
    return null;
  }
}

const index = {};
let made = 0;
for (const d of fs.readdirSync(DIR, { withFileTypes: true })) {
  if (!d.isDirectory() || SKIP(d.name)) continue;
  const folder = d.name.normalize('NFC');
  const id = hid('dir:' + folder);
  const files = fs
    .readdirSync(path.join(DIR, d.name), { withFileTypes: true })
    .filter((f) => f.isFile() && !SKIP(f.name) && rank(path.extname(f.name).slice(1).toLowerCase()) < 9)
    .map((f) => ({ name: f.name.normalize('NFC'), path: path.join(DIR, d.name, f.name), ext: path.extname(f.name).slice(1).toLowerCase() }))
    .sort((a, b) => rank(a.ext) - rank(b.ext) || a.name.localeCompare(b.name, 'ru'));
  // разнообразие: сначала по одному каждого типа, потом остальные
  const order = [];
  const seen = new Set();
  for (const f of files) if (!seen.has(f.ext)) (seen.add(f.ext), order.push(f));
  for (const f of files) if (!order.includes(f)) order.push(f);

  index[id] = [];
  for (const f of order) {
    if (index[id].length >= PER_FOLDER) break;
    const png = render(f.path);
    if (!png) continue;
    const n = index[id].length + 1;
    const out = path.join(OUT, `${id}-${n}.jpg`);
    try {
      execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', '-Z', String(SIZE), png, '--out', out], { stdio: 'ignore', timeout: 60000 });
    } catch {
      continue;
    }
    if (!fs.existsSync(out)) continue;
    index[id].push({ img: `${id}-${n}.jpg`, kind: f.ext });
    made++;
  }
  console.log(`  ${folder}: ${index[id].length} превью`);
}
fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify(index));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`Готово: ${made} превью → private/materials/.previews`);
