'use strict';

require('dotenv').config({ quiet: true });
const { loadConfig } = require('./src/config');
const { openDb } = require('./src/db');
const { createTelegram } = require('./src/telegram');
const { createApp } = require('./src/app');
const { createMaterials } = require('./src/materials');
const path = require('path');

const config = loadConfig();
const db = openDb(config.dataDir);
const telegram = createTelegram({ config, db });
const materials = createMaterials({ dir: config.materialsDir, cacheDir: path.join(config.dataDir, 'cache'), title: config.folderTitle });
// Разовый сброс заявок (RESET_DB_ONCE=<любая метка>): перед удалением — полная копия базы в DATA_DIR/backup-*.db
const resetKey = (process.env.RESET_DB_ONCE || '').trim();
if (resetKey && db.getMeta('reset_once') !== resetKey) {
  const backup = path.join(config.dataDir, `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  db.raw.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
  const n = db.resetAll();
  db.setMeta('reset_once', resetKey);
  console.log(`[db] разовый сброс: удалено записей ${n}, копия: ${backup}`);
}
const app = createApp({ config, db, telegram, materials });

const server = app.listen(config.port, () => {
  console.log(`[http] сайт запущен: http://localhost:${config.port}  (данные: ${config.dataDir})`);
});
// загрузка материалов (сотни МБ) может идти долго
server.requestTimeout = 60 * 60 * 1000;
telegram.start();
// собрать ZIP-архивы заранее, чтобы первое скачивание было мгновенным
setTimeout(() => materials.warm(), 3000).unref();

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`[app] ${sig}: остановка…`);
  await telegram.stop().catch(() => {});
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
