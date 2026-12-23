#!/usr/bin/env bash
# FTD slice-4 verification against a live `wrangler dev` (workerd + local D1).
#
# Covers: the site & repo scanner (trap URL, clean URL, GitHub repo inspection
# against a local stand-in, history, validation, app-key isolation), the CORS
# snippet shipped in the dashboard build, and the @ftd/cli end to end (init,
# scan, fix --dry-run, fix apply).
#
# Usage: scripts/verify-slice4.sh
set -u
source /home/z/my-project/scripts/ftd-env.sh
ROOT="$FTD_ROOT"
LOGS="$ROOT/.ftd/logs"
LOG="$LOGS/wrangler-dev-slice4.log"
HDR="$LOGS/admin-header.txt"
TMP="$LOGS/last-response.json"
mkdir -p "$LOGS"

KEY=$(sed -n 's/^FTD_ADMIN_KEY=//p' "$ROOT/apps/api/.dev.vars" | tr -d '"\r')
if [ -z "$KEY" ]; then echo "FTD_ADMIN_KEY is missing from apps/api/.dev.vars"; exit 1; fi
(umask 077; printf 'X-Admin-Key: %s\n' "$KEY" > "$HDR"); unset KEY

B="http://127.0.0.1:8787"
STANDIN="http://127.0.0.1:8791"
FAILS=0
CHECKS=0

WPID=""
SPID=""
stop_servers() {
  [ -n "$WPID" ] && kill -TERM -- "-$WPID" 2>/dev/null
  [ -n "$SPID" ] && kill -TERM -- "-$SPID" 2>/dev/null
  sleep 1
  pkill -TERM -f 'bin/workerd' 2>/dev/null
  rm -f "$HDR"
}
trap stop_servers EXIT

call() {
  local method="$1" path="$2" json="${3:-}"
  if [ -n "$json" ]; then
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" -H 'content-type: application/json' -X "$method" --data "$json" "$B$path")
  else
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" -X "$method" "$B$path")
  fi
}
val() {
  node -e 'let v;try{v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch{};for(const k of process.argv.slice(2))v=v==null?undefined:v[k];console.log(v===undefined||v===null?"":typeof v==="object"?JSON.stringify(v):String(v))' "$TMP" "$@"
}
pick() {
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));eval(process.argv[2])' "$TMP" "$1"
}
step() { echo; echo "=== $1 ==="; }
ok() { CHECKS=$((CHECKS+1)); echo "  ok    $*"; }
fail() { CHECKS=$((CHECKS+1)); FAILS=$((FAILS+1)); echo "  FAIL  $*"; }
expect_status() {
  if [ "$HTTP_CODE" = "$1" ]; then ok "$2 [$HTTP_CODE]"; else fail "$2 [expected $1, got $HTTP_CODE]: $(head -c 300 "$TMP")"; fi
}
expect_value() {
  if [ "$1" = "$2" ]; then ok "$3: $2"; else fail "$3: expected '$1', got '$2'"; fi
}
contains() {
  if grep -qF -- "$1" "$TMP"; then ok "$2"; else fail "$2: response does not contain '$1'"; fi
}

cd "$ROOT/apps/api" || exit 1

if curl -s -o /dev/null -m 2 "$B/api/health"; then
  echo "port 8787 already answers; stop the other dev server first"; exit 1
fi

echo "=== 0. migrations applied to the local D1 (0000_* .. 0003_*) ==="
pnpm run db:migrate:local > "$LOGS/migrate4.out" 2>&1
MIGRATE_STATUS=$?
echo "  migration files: $(ls "$ROOT/apps/api/migrations" | grep -E '^[0-9]{4}_' | tr '\n' ' ')"
CHECKS=$((CHECKS+1)); if [ "$MIGRATE_STATUS" = 0 ] && ls "$ROOT/apps/api/migrations" | grep -q '^0003_'; then ok "wrangler d1 migrations apply --local (0003 present)"; else fail "migrations exited $MIGRATE_STATUS"; fi
# a fresh run must not see scans from earlier verification runs
pnpm exec wrangler d1 execute ftd-db --local --command "DELETE FROM site_scans" > /dev/null 2>&1

setsid node node_modules/wrangler/bin/wrangler.js dev --port 8787 --ip 127.0.0.1 --test-scheduled \
  --var "FTD_SCANNER_GITHUB_URL:$STANDIN" > "$LOG" 2>&1 &
WPID=$!
setsid node "$ROOT/scripts/slice4-standin.mjs" 8791 > "$LOGS/standin-slice4.log" 2>&1 &
SPID=$!
READY=0
for i in $(seq 1 60); do
  if curl -s -o /dev/null -m 2 "$B/api/health" && curl -s -o /dev/null -m 2 "$STANDIN/trap"; then READY=1; break; fi
  sleep 1
done
CHECKS=$((CHECKS+1)); if [ "$READY" = 1 ]; then ok "wrangler dev and slice4 stand-in are up (${i}s)"; else fail "dev server or stand-in did not start"; fi

step "1. scanner validation and auth"
call POST /api/scanner/scan '{}'
expect_value 400 "$HTTP_CODE" "POST /api/scanner/scan without url/repo"
call POST /api/scanner/scan '{"url":"not-a-url"}'
expect_value 400 "$HTTP_CODE" "POST /api/scanner/scan with a malformed url"
call GET /api/scanner/history
expect_status 200 "GET /api/scanner/history (admin)"

step "2. trap scan: every free-tier trap is caught"
call POST /api/scanner/scan '{"url":"'"$STANDIN"'/trap"}'
expect_status 201 "POST /api/scanner/scan (trap URL)"
SCORE=$(val data score)
if [ "$SCORE" -le 50 ] 2>/dev/null; then ok "health score $SCORE <= 50"; else fail "health score $SCORE > 50"; fi
CRIT=$(pick 'console.log(r.data.items.filter(i=>i.severity==="critical").length)')
expect_value 2 "$CRIT" "critical findings (image optimizer + supabase egress)"
contains "migrate-supabase-to-r2.mjs" "fix snippet mentions the migration script"
if [ "$(val data supabaseToR2Script)" != "" ]; then ok "Supabase-to-R2 script generated"; else fail "script missing"; fi
call GET /api/scanner/history
expect_value 1 "$(val data scans length)" "scan recorded in history"
expect_value true "$(val data scans 0 hasR2Script)" "history flags the script"

step "3. clean scan: 100/100 and no script"
call POST /api/scanner/scan '{"url":"'"$STANDIN"'/clean"}'
expect_value 100 "$(val data score)" "health score"
expect_value "" "$(val data supabaseToR2Script)" "no migration script"

step "4. repo scan: GitHub stand-in inspected"
call POST /api/scanner/scan '{"repo":"acme/site","githubToken":"ghp_demo"}'
expect_status 201 "POST /api/scanner/scan (repo)"
expect_value acme/site "$(val data repo)" "repo recorded"
SEV=$(pick 'console.log(r.data.items.find(i=>i.id==="repo_next_config").severity)')
expect_value ok "$SEV" "next.config has unoptimized:true"
SEV=$(pick 'console.log(r.data.items.find(i=>i.id==="repo_workflows").severity)')
expect_value warning "$SEV" "two deploy pipelines flagged"
grep -q "auth=Bearer ghp_demo" "$LOGS/standin-slice4.log" && ok "GitHub token reached the API (as Authorization header)" || fail "token header missing at the stand-in"
call GET /api/scanner/history
if grep -qF "ghp_demo" "$TMP"; then fail "GitHub token leaked into the history response"; else ok "GitHub token is not stored in history"; fi

step "5. repo with no workflows -> auto-fixable warning"
call POST /api/scanner/scan '{"repo":"acme/empty"}'
AUTO=$(pick 'console.log(r.data.items.find(i=>i.id==="repo_workflows").autoFixable)')
expect_value true "$AUTO" "ftd fix can create the workflow"
call POST /api/scanner/scan '{"repo":"acme/empty"}'
expect_status 201 "repeat scan is accepted"

step "6. CORS snippet shipped in the dashboard build"
ASSET=$(curl -s "$B/" | grep -oE '/assets/index-[^"]+\.js' | head -1)
HTTP_CODE=$(curl -s -o "$TMP" -w '%{http_code}' "$B$ASSET")
expect_value 200 "$HTTP_CODE" "GET dashboard bundle"
contains "Bucket CORS setup" "Storage Hub ships the CORS setup card"

step "7. CLI end to end (@ftd/cli)"
CLI="$ROOT/packages/cli/dist/ftd.js"
CLI_TMP=$(mktemp -d)
cd "$CLI_TMP"
node "$CLI" init demo-app --yes --hub "http://127.0.0.1:8787" > "$LOGS/cli-init.out" 2>&1
CLI_INIT=$?
CHECKS=$((CHECKS+1)); if [ "$CLI_INIT" = 0 ] && [ -f "$CLI_TMP/demo-app/package.json" ] && [ -f "$CLI_TMP/demo-app/.env.example" ] && grep -q '"name": "demo-app"' "$CLI_TMP/demo-app/package.json"; then ok "ftd init demo-app --yes (scaffolded + renamed)"; else fail "ftd init exited $CLI_INIT"; fi
CHECKS=$((CHECKS+1)); if grep -q "Next steps" "$LOGS/cli-init.out" && grep -q "ZeroCostUploader" "$LOGS/cli-init.out"; then ok "init prints the setup steps"; else fail "init output incomplete"; fi
CHECKS=$((CHECKS+1)); if grep -q 'FTD_HUB_URL=http://127.0.0.1:8787' "$CLI_TMP/demo-app/.env.example"; then ok "--hub wrote the hub URL into .env.example"; else fail "hub URL missing from .env.example"; fi

node "$CLI" scan "$CLI_TMP/demo-app" > "$LOGS/cli-scan.out" 2>&1
CLI_SCAN=$?
CHECKS=$((CHECKS+1)); if [ "$CLI_SCAN" = 0 ] && grep -q "100/100" "$LOGS/cli-scan.out"; then ok "ftd scan of the scaffolded app reports 100/100"; else fail "ftd scan exited $CLI_SCAN: $(tail -3 "$LOGS/cli-scan.out")"; fi

# a trap-ridden project: ftd scan -> ftd fix --dry-run -> ftd fix apply
mkdir -p "$CLI_TMP/trap/.github/workflows" "$CLI_TMP/trap/src"
printf 'module.exports = { reactStrictMode: true };\n' > "$CLI_TMP/trap/next.config.js"
printf 'name: Deploy Vercel\n' > "$CLI_TMP/trap/.github/workflows/deploy-vercel.yml"
printf 'name: Deploy Netlify\n' > "$CLI_TMP/trap/.github/workflows/deploy-netlify.yml"
printf 'export const avatar = "https://abc123.supabase.co/storage/v1/object/public/avatars/me.png";\n' > "$CLI_TMP/trap/src/data.ts"

node "$CLI" scan "$CLI_TMP/trap" > "$LOGS/cli-scan-trap.out" 2>&1
CLI_SCAN_TRAP=$?
CHECKS=$((CHECKS+1)); if [ "$CLI_SCAN_TRAP" = 1 ] && grep -qE "critical" "$LOGS/cli-scan-trap.out"; then ok "ftd scan exits 1 and reports the traps"; else fail "ftd scan on the trap project did not flag it (exit $CLI_SCAN_TRAP)"; fi

node "$CLI" fix --local "$CLI_TMP/trap" --dry-run > "$LOGS/cli-fix-dry.out" 2>&1
CHECKS=$((CHECKS+1)); if [ $? -eq 0 ] && grep -q "dry run" "$LOGS/cli-fix-dry.out" && grep -q "next.config.js" "$LOGS/cli-fix-dry.out" && [ ! -f "$CLI_TMP/trap/.github/workflows/ftd-deploy.yml" ]; then ok "ftd fix --dry-run plans without writing"; else fail "ftd fix --dry-run behaviour wrong"; fi

node "$CLI" fix --local "$CLI_TMP/trap" > "$LOGS/cli-fix.out" 2>&1
CLI_FIX=$?
CHECKS=$((CHECKS+1)); if [ "$CLI_FIX" = 0 ] && grep -q "images: { unoptimized: true }," "$CLI_TMP/trap/next.config.js" && [ -f "$CLI_TMP/trap/.github/workflows/ftd-deploy.yml" ] && [ -f "$CLI_TMP/trap/scripts/migrate-supabase-to-r2.mjs" ]; then ok "ftd fix applied all three changes"; else fail "ftd fix exited $CLI_FIX or wrote the wrong files"; fi

rm -rf "$CLI_TMP"

step "8. every scan is recorded, audit trail is"
call GET /api/scanner/history
expect_value 5 "$(val data scans length)" "five recorded scans (trap, clean, repo, empty x2)"
call GET /api/audit
contains "scanner.scan" "scans are audited"

step "9. static dashboard served by the same Worker"
HTML=$(curl -s -m 10 "$B/")
if echo "$HTML" | grep -q 'id="root"'; then ok "GET / serves the dashboard"; else fail "GET / does not serve the dashboard"; fi

step "10. clean the demo scan rows"
stop_servers
WPID=""; SPID=""
cd "$ROOT/apps/api" || exit 1
pnpm exec wrangler d1 execute ftd-db --local --command "DELETE FROM site_scans" > /dev/null 2>&1
LEFT=$(pnpm exec wrangler d1 execute ftd-db --local --json --command "SELECT COUNT(*) AS n FROM site_scans" 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.parse(d)[0].results[0].n)}catch{console.log("?")}})')
expect_value 0 "$LEFT" "site_scans rows left"

echo
echo "=== wrangler dev log ==="
if grep -qiE 'unhandled error|✘ \[ERROR\]' "$LOG"; then echo "  errors in the dev log:"; grep -iE 'unhandled error|✘ \[ERROR\]' "$LOG" | head -5 | sed 's/^/  /'; else ok "no unhandled errors in the dev log"; fi
echo
if [ "$FAILS" = 0 ]; then echo "RESULT: all $CHECKS checks passed"; else echo "RESULT: $FAILS of $CHECKS checks FAILED"; exit 1; fi
