#!/usr/bin/env bash
# FTD local development: install deps, generate D1 migrations, apply them locally, run checks.
set -euo pipefail
source /home/z/my-project/scripts/ftd-env.sh
cd "$FTD_ROOT"

echo "### pnpm install"
pnpm install --no-frozen-lockfile

echo "### drizzle-kit generate (apps/api)"
pnpm --filter @ftd/api db:generate

echo "### wrangler d1 migrations apply --local"
pnpm --filter @ftd/api db:migrate:local

echo "### turbo typecheck / build / test"
pnpm typecheck
pnpm build
pnpm test
