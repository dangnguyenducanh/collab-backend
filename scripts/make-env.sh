#!/usr/bin/env bash
# Create .env with random secrets if it does not exist (never overwrites).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && { echo ".env exists"; exit 0; }
rand() { head -c 24 /dev/urandom | base64 | tr -d '/+=\n' ; }
cat > .env <<EOT
PG_PASSWORD=$(rand)
JWT_SECRET=$(rand)$(rand)
LB_MODE=rr
GW_CPU_QUOTA_US=4000
EOT
chmod 600 .env
echo "created .env"
