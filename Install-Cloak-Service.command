#!/bin/zsh
# One-time registration from the logged-in user's normal Terminal.
set -eu
cd "${0:A:h}"
node scripts/dashboard-launch-agent.cjs install
node scripts/dashboard-launch-agent.cjs status
echo "Blank-browser result: bridge/data/dashboard-agent-preflight.json (written after the service starts)."
