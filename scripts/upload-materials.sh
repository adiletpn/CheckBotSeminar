#!/usr/bin/env bash
# Загрузить папку private/materials на сервер (на Railway Volume).
# Использование:  scripts/upload-materials.sh https://ваш-сайт.up.railway.app
# Токен берётся из UPLOAD_TOKEN в .env (тот же, что в переменных Railway).
set -euo pipefail
cd "$(dirname "$0")/.."
URL="${1:-${SITE_URL:-}}"
[ -z "$URL" ] && { echo "Укажите адрес сайта: scripts/upload-materials.sh https://..."; exit 1; }
TOKEN="${UPLOAD_TOKEN:-$(grep -E '^UPLOAD_TOKEN=' .env 2>/dev/null | cut -d= -f2-)}"
[ -z "$TOKEN" ] && { echo "Нет UPLOAD_TOKEN в .env"; exit 1; }
[ -d private/materials ] || { echo "Нет папки private/materials"; exit 1; }
echo "Готовлю превью для тизера…"
node scripts/make-previews.js || echo "(превью пропущены)"
echo "Файлов: $(find private/materials -type f ! -name '.*' | wc -l | tr -d ' '), размер: $(du -sh private/materials | cut -f1)"
echo "Загружаю на $URL …"
# COPYFILE_DISABLE — чтобы macOS не добавлял служебные ._файлы
COPYFILE_DISABLE=1 tar --exclude='.DS_Store' --exclude='._*' -cf - -C private/materials . \
  | curl --fail-with-body -sS -T - -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/x-tar" \
         "${URL%/}/admin/materials"
echo
