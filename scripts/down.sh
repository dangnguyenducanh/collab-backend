#!/usr/bin/env bash
# Tear everything down: containers, volumes, orphans, and the images built by this project.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose -p collab-backend down -v --remove-orphans
docker image rm collab-backend-gateway:latest 2>/dev/null || true
echo "down"
