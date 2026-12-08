#!/usr/bin/env bash
# Arranca el servidor con las librerías que necesita Chromium.
set -e
cd "$(dirname "$0")"

export LD_LIBRARY_PATH="$PWD/vendor/libs/usr/lib/x86_64-linux-gnu:$PWD/vendor/libs/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PORT="${PORT:-4120}"

exec node server.js
