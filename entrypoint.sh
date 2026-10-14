#!/bin/bash
set -euo pipefail

cd /app
mkdir -p bridge/data/meetings bridge/data/logs

echo "[entrypoint] Starting manager on ${MANAGER_PORT:-8000}..."
exec node bridge/manager/index.js
