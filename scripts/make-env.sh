#!/usr/bin/env bash
# Create .env with random secrets if it does not exist (never overwrites).
set -euo pipefail
cd "$(dirname "$0")/.."
rand() { head -c 24 /dev/urandom | base64 | tr -d '/+=\n' ; }
if [ -f .env ]; then
  grep -q '^GRAFANA_PASSWORD=' .env || echo "GRAFANA_PASSWORD=$(rand)" >> .env   # added in step 2
  echo ".env exists"; exit 0
fi
cat > .env <<EOT
PG_PASSWORD=$(rand)
JWT_SECRET=$(rand)$(rand)
LB_MODE=rr
GW_CPU_QUOTA_US=4000
GRAFANA_PASSWORD=$(rand)
EOT
chmod 600 .env
echo "created .env"
