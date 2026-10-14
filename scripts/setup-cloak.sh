#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --ignore-scripts --no-audit --no-fund
"${PYTHON:-python3.13}" -m venv .venv
.venv/bin/python -m pip install -r requirements-lock.txt
npm run browser:install
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
fi
printf '\nSetup complete. Configure .env, then run npm start.\n'
