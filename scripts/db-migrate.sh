#!/usr/bin/env bash
# Regenerate the Drizzle migration for the current schema and apply every
# migration to the local D1 database. Slice 2 adds 0001_*; 0000_* is never edited.
set -euo pipefail
cd /home/z/my-project
# shellcheck disable=SC1091
source scripts/ftd-env.sh

NAME="${1:-slice2_shield_failover_keepalive}"
pnpm --filter @ftd/api exec drizzle-kit generate --name "$NAME"
pnpm --filter @ftd/api run db:migrate:local
