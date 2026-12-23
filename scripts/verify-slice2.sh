#!/usr/bin/env bash
# FTD slice-2 verification against a live `wrangler dev` (workerd + local D1 + Cron Trigger).
#
# No real provider account is needed. The Cloudflare, Netlify and Vercel connections
# are registered with a dummy token, so the real provider APIs answer with their
# "invalid token" response and the engines' fallbacks (manual usage + health probe,
# explained Cloudflare errors) are what gets exercised. Health probes and the
# Supabase keep-alive pings go to a local stand-in server:
#   scripts/supabase-standin.mjs on 127.0.0.1:8799 = healthy host / Supabase project
#   127.0.0.1:8798 = nothing listens there (outage: connection refused)
#
# Every step checks its HTTP status and the key values; the exit code is non-zero
# when a check fails. The checks judge FTD's own behaviour, because what the real
# Cloudflare API answers an unusable token changes with its throttling (HTTP 400
# codes 6003/9106, then 403, then 429). One run makes about 20 such requests.
#
# Usage: scripts/verify-slice2.sh [--keep]       --keep leaves the demo rows in the local D1
#        scripts/verify-slice2.sh --clean-only   removes demo rows left by an earlier --keep run
set -u
source /home/z/my-project/scripts/ftd-env.sh
ROOT="$FTD_ROOT"
LOGS="$ROOT/.ftd/logs"
LOG="$LOGS/wrangler-dev.log"
HDR="$LOGS/admin-header.txt"
TMP="$LOGS/last-response.json"
mkdir -p "$LOGS"

KEEP=0
CLEAN_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --keep) KEEP=1 ;;
    --clean-only) CLEAN_ONLY=1 ;;
    *) echo "unknown option: $arg"; exit 2 ;;
  esac
done

# The admin key is read from apps/api/.dev.vars and handed to curl through a
# mode-600 header file, so it never appears on a command line or in this log.
KEY=$(sed -n 's/^FTD_ADMIN_KEY=//p' "$ROOT/apps/api/.dev.vars" | tr -d '"\r')
if [ -z "$KEY" ]; then echo "FTD_ADMIN_KEY is missing from apps/api/.dev.vars"; exit 1; fi
(umask 077; printf 'X-Admin-Key: %s\n' "$KEY" > "$HDR")
unset KEY

B="http://127.0.0.1:8787"
UP="http://127.0.0.1:8799"
DOWN="http://127.0.0.1:8798"
DEMO_ZONE="0123456789abcdef0123456789abcdef"
# Not secrets: token-shaped dummy values whose only job is to prove they are sealed and masked.
DEMO_TOKEN="ftd0demo0token0not0a0real0secret00000000"
DEMO_ANON="ftd-demo-anon-key-not-a-real-secret"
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

# call METHOD PATH [JSON] -> stores the response in $TMP and its status in HTTP_CODE
call() {
  local method="$1" path="$2" json="${3:-}"
  if [ -n "$json" ]; then
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" -H 'content-type: application/json' -X "$method" --data "$json" "$B$path")
  else
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" -X "$method" "$B$path")
  fi
}
# val KEY [KEY ...] -> a nested value of the last response ("" when absent)
val() {
  node -e 'let v;try{v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch{};for(const k of process.argv.slice(2))v=v==null?undefined:v[k];console.log(v===undefined||v===null?"":typeof v==="object"?JSON.stringify(v):String(v))' "$TMP" "$@"
}
# pick 'JS statements over r' -> runs node code against the parsed last response
pick() {
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));eval(process.argv[2])' "$TMP" "$1"
}
step() { echo; echo "=== $1 ==="; }
ok() { CHECKS=$((CHECKS+1)); echo "  ok    $*"; }
fail() { CHECKS=$((CHECKS+1)); FAILS=$((FAILS+1)); echo "  FAIL  $*"; }
# expect_status STATUS LABEL
expect_status() {
  if [ "$HTTP_CODE" = "$1" ]; then ok "$2 [$HTTP_CODE]"; else fail "$2 [expected $1, got $HTTP_CODE]: $(head -c 300 "$TMP")"; fi
}
# expect_value EXPECTED ACTUAL LABEL
expect_value() {
  if [ "$1" = "$2" ]; then ok "$3: $2"; else fail "$3: expected '$1', got '$2'"; fi
}
# contains NEEDLE LABEL
contains() {
  if grep -qF -- "$1" "$TMP"; then ok "$2"; else fail "$2: response does not contain '$1'"; fi
}

cleanup_demo_rows() {
  # dependants first: keep-alive targets, failover groups on a demo connection, then the connections
  local demo_connections
  call GET /api/connections
  demo_connections=$(pick 'console.log(JSON.stringify(r.data.connections.filter(c=>c.label.startsWith("FTD demo")).map(c=>c.id)))')
  call GET /api/keepalive
  for id in $(pick 'for(const t of r.data.targets)if(t.label.startsWith("FTD demo"))console.log(t.id)'); do
    call DELETE "/api/keepalive/$id"
  done
  call GET /api/failover
  for id in $(DEMO_CONNECTIONS="$demo_connections" pick 'for(const g of r.data.groups)if(JSON.parse(process.env.DEMO_CONNECTIONS).includes(g.connectionId))console.log(g.id)'); do
    call DELETE "/api/failover/$id"
  done
  for id in $(echo "$demo_connections" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const id of JSON.parse(d))console.log(id)})'); do
    call DELETE "/api/connections/$id"
  done
}

# Deleting a connection removes its Auto-Shield rows through the API (checked in
# step 21). This direct D1 delete only clears rows that runs before that rule
# existed left behind, once the dev server has released the database.
remove_demo_shield_rows() {
  pnpm exec wrangler d1 execute ftd-db --local --command "DELETE FROM shield_zones WHERE zone_id = '$DEMO_ZONE'" > "$LOGS/d1-cleanup.out" 2>&1
  echo "  demo Auto-Shield rows left in the local D1: $(pnpm exec wrangler d1 execute ftd-db --local --json --command "SELECT COUNT(*) AS n FROM shield_zones WHERE zone_id = '$DEMO_ZONE'" 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.parse(d)[0].results[0].n)}catch{console.log("unknown")}})')"
}

cd "$ROOT/apps/api" || exit 1

if curl -s -o /dev/null -m 2 "$B/api/health"; then
  echo "port 8787 already answers; stop the other dev server first"; exit 1
fi

echo "=== 0. migrations applied to the local D1 (0000_* then 0001_*) ==="
pnpm run db:migrate:local > "$LOGS/migrate.out" 2>&1
MIGRATE_STATUS=$?
grep -vE '^\s*$' "$LOGS/migrate.out" | tail -5 | sed 's/^/  /'
echo "  migration files: $(ls "$ROOT/apps/api/migrations" | grep -E '^[0-9]{4}_' | tr '\n' ' ')"
CHECKS=$((CHECKS+1)); if [ "$MIGRATE_STATUS" = 0 ]; then ok "wrangler d1 migrations apply --local"; else fail "migrations exited $MIGRATE_STATUS"; fi

setsid node node_modules/wrangler/bin/wrangler.js dev --port 8787 --ip 127.0.0.1 --test-scheduled > "$LOG" 2>&1 &
WPID=$!
setsid node "$ROOT/scripts/supabase-standin.mjs" 8799 > "$LOGS/standin.log" 2>&1 &
SPID=$!
READY=0
for i in $(seq 1 60); do
  if curl -s -o /dev/null -m 2 "$B/api/health" && curl -s -o /dev/null -m 2 "$UP/auth/v1/health"; then READY=1; break; fi
  sleep 1
done
CHECKS=$((CHECKS+1)); if [ "$READY" = 1 ]; then ok "wrangler dev --test-scheduled is up (${i}s)"; else fail "dev server or stand-in did not start"; fi

if [ "$CLEAN_ONLY" = 1 ]; then
  step "cleanup of demo rows"
  cleanup_demo_rows
  call GET /api/connections; echo "  demo connections left: $(grep -o 'FTD demo' "$TMP" | wc -l)"
  call GET /api/keepalive; echo "  demo keep-alive targets left: $(grep -o 'FTD demo' "$TMP" | wc -l)"
  stop_servers
  WPID=""; SPID=""
  remove_demo_shield_rows
  exit 0
fi

cleanup_demo_rows # rows an interrupted earlier run may have left behind

step "1. health (no auth)"
call GET /api/health; expect_status 200 "GET /api/health"
echo "  $(val data status) - $(val data time)"

step "2. auth: requests without the admin key are rejected"
HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$B/api/shield"); expect_value 401 "$HTTP_CODE" "no key -> /api/shield"
HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$B/api/failover"); expect_value 401 "$HTTP_CODE" "no key -> /api/failover"
HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$B/api/keepalive"); expect_value 401 "$HTTP_CODE" "no key -> /api/keepalive"
HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' -H "X-Admin-Key: wrong" "$B/api/watchdog/runs"); expect_value 401 "$HTTP_CODE" "wrong key -> /api/watchdog/runs"

step "3. overview counters (Slice 2 fields)"
call GET /api/overview; expect_status 200 "GET /api/overview"
echo "  $(val data)"

step "4. demo provider connections (dummy tokens, sealed credentials)"
call POST /api/connections '{"providerId":"cloudflare_pages","label":"FTD demo Cloudflare","credentials":{"account_id":"00000000000000000000000000000000","api_token":"'"$DEMO_TOKEN"'"}}'
expect_status 201 "POST /api/connections (Cloudflare)"; CF_ID=$(val data id)
call POST /api/connections '{"providerId":"netlify","label":"FTD demo Netlify","credentials":{"access_token":"'"$DEMO_TOKEN"'"}}'
expect_status 201 "POST /api/connections (Netlify)"; NETLIFY_ID=$(val data id)
call POST /api/connections '{"providerId":"vercel","label":"FTD demo Vercel","credentials":{"access_token":"'"$DEMO_TOKEN"'"}}'
expect_status 201 "POST /api/connections (Vercel, without the optional team id)"; VERCEL_ID=$(val data id)
call GET /api/connections
pick 'for(const c of r.data.connections.filter(c=>c.label.startsWith("FTD demo")))console.log(`  ${c.label}: ${c.providerId}, masked ${c.maskedCredentials.map(m=>m.name+"="+m.maskedValue).join(", ")}`)'

step "5. Auto-Shield zone picker: the real Cloudflare API answers the dummy token"
call GET "/api/shield/zones?connectionId=$CF_ID"; expect_status 502 "GET /api/shield/zones"
expect_value CLOUDFLARE_ERROR "$(val code)" "error code"
echo "  $(val error)"

step "6. Auto-Shield dry run (Bot Fight Mode selected): reads only, nothing is changed or stored"
call GET /api/shield; ZONES_BEFORE=$(val data zones length)
call POST /api/shield/apply '{"connectionId":"'"$CF_ID"'","zoneId":"'"$DEMO_ZONE"'","rules":{"botFight":true,"hotlink":false,"rateLimit":false,"edgeCache":false},"dryRun":true}'
expect_status 200 "POST /api/shield/apply dryRun:true"
expect_value true "$(val data dryRun)" "dryRun"
expect_value 1 "$(val data plan length)" "planned rules"
pick 'for(const p of r.data.plan)console.log(`  ${p.label}: ${p.change}`)'
call GET /api/shield; expect_value "$ZONES_BEFORE" "$(val data zones length)" "zones stored after the dry run (unchanged)"

step "7. Auto-Shield apply (Bot Fight Mode selected): the rule reports why Cloudflare refused it"
call POST /api/shield/apply '{"connectionId":"'"$CF_ID"'","zoneId":"'"$DEMO_ZONE"'","rules":{"botFight":true,"hotlink":false,"rateLimit":false,"edgeCache":false}}'
expect_status 200 "POST /api/shield/apply"
pick 'for(const x of r.data.results)console.log(`  ${x.label}: ${x.status} - ${x.detail}`)'
expect_value error "$(val data results 0 status)" "Bot Fight Mode result with an unusable token"
expect_value 3 "$(pick 'console.log(r.data.results.filter(x=>x.status==="skipped").length)')" "rules skipped because they were not selected"
call GET /api/shield; expect_value "$((ZONES_BEFORE + 1))" "$(val data zones length)" "zones stored after the apply"
call GET /api/audit
ACTIONS=$(pick 'console.log([...new Set(r.data.entries.map(e=>e.action))].filter(a=>a.startsWith("shield.")).sort().join(" "))')
case "$ACTIONS" in
  *shield.apply*shield.rule.bot_fight*) ok "audit log: $ACTIONS" ;;
  *) fail "audit log is missing shield entries: $ACTIONS" ;;
esac

step "8. Auto-Shield live status"
call GET "/api/shield/status?connectionId=$CF_ID&zoneId=$DEMO_ZONE"; expect_status 200 "GET /api/shield/status"
pick 'for(const x of r.data.rules)console.log(`  ${x.label}: ${x.state} - ${x.detail}`)'

step "9. create a failover group: Pages #1, Netlify #2, Vercel #3"
call POST /api/failover '{"domain":"example.com","zoneId":"'"$DEMO_ZONE"'","recordName":"www.example.com","connectionId":"'"$CF_ID"'","proxied":true,"thresholdPercent":85,"commercialSafeOnly":true,"cooldownMinutes":30,"failureThreshold":2,"targets":[{"providerId":"cloudflare_pages","priority":1,"cnameTarget":"ftd-demo.pages.dev","healthUrl":"'"$UP"'","enabled":true},{"providerId":"netlify","priority":2,"cnameTarget":"ftd-demo.netlify.app","healthUrl":"'"$UP"'","connectionId":"'"$NETLIFY_ID"'","monthlyQuotaBytes":107374182400,"usedPct":90,"enabled":true},{"providerId":"vercel","priority":3,"cnameTarget":"cname.vercel-dns.com","healthUrl":"'"$DOWN"'","connectionId":"'"$VERCEL_ID"'","monthlyQuotaBytes":107374182400,"usedPct":5,"enabled":true}]}'
expect_status 201 "POST /api/failover"; GROUP_ID=$(val data id)
expect_value 3 "$(val data targets length)" "targets in the group"
expect_value unknown "$(val data dnsRecord status)" "DNS record state right after creation (the dummy token cannot read the zone)"

step "10. check now, twice: usage fallbacks, health probes and the failover rules"
call POST "/api/failover/$GROUP_ID/check"; expect_status 200 "POST /api/failover/:id/check (1st)"
pick 'for(const t of r.data.group.targets)console.log(`  #${t.priority} ${t.label}: usage ${t.usage.pct==null?"n/a":t.usage.pct+"%"} (${t.usage.source}; ${t.usage.note}) health ${t.health.status}, ${t.health.consecutiveFailures} failed probe(s), eligible=${t.eligible}`)'
expect_value 1 "$(val data group targets 2 health consecutiveFailures)" "Vercel failed probes after the 1st check"
expect_value up "$(val data group targets 2 health status)" "Vercel health after the 1st check (failure threshold is 2)"
expect_value 90 "$(val data group targets 1 usage pct)" "Netlify usage from the tracked value"
call POST "/api/failover/$GROUP_ID/check"; expect_status 200 "POST /api/failover/:id/check (2nd)"
expect_value down "$(val data group targets 2 health status)" "Vercel health after the 2nd failed probe"
expect_value false "$(val data group targets 2 eligible)" "Vercel eligible"
expect_value skipped "$(val data evaluation action)" "evaluation action (the DNS record cannot be read with the dummy token)"
echo "  $(val data evaluation detail)"

step "11. change the group settings and a target's tracked usage"
call PATCH "/api/failover/$GROUP_ID" '{"thresholdPercent":80,"cooldownMinutes":15}'; expect_status 200 "PATCH /api/failover/:id"
expect_value 80 "$(val data thresholdPercent)" "threshold"
expect_value 15 "$(val data cooldownMinutes)" "cooldown minutes"
call GET "/api/failover/$GROUP_ID"; NETLIFY_TID=$(pick 'console.log(r.data.targets.find(t=>t.providerId==="netlify").id)')
call PATCH "/api/failover/$GROUP_ID/targets/$NETLIFY_TID" '{"usedPct":40}'; expect_status 200 "PATCH /api/failover/:id/targets/:targetId"
expect_value 40 "$(pick 'console.log(r.data.targets.find(t=>t.providerId==="netlify").usage.pct)')" "Netlify tracked usage"

step "12. manual switch: Cloudflare rejects the dummy token, nothing changes"
call POST "/api/failover/$GROUP_ID/switch" "{\"targetId\":\"$NETLIFY_TID\"}"
expect_status 502 "POST /api/failover/:id/switch"
expect_value CLOUDFLARE_DNS_ERROR "$(val code)" "error code"
echo "  $(val error)"
call GET "/api/failover/$GROUP_ID"; expect_value "" "$(val data lastSwitchedAt)" "last switch time (no switch happened)"

step "13. register Supabase keep-alive targets: REST ping, health ping, and a wrong ping path"
call POST /api/keepalive '{"label":"FTD demo Supabase REST","url":"'"$UP"'","anonKey":"'"$DEMO_ANON"'","pingIntervalHours":72}'
expect_status 201 "POST /api/keepalive (anon key)"; K_REST=$(val data id)
call POST /api/keepalive '{"label":"FTD demo Supabase health","url":"'"$UP"'/","pingIntervalHours":24}'
expect_status 201 "POST /api/keepalive (no key)"; K_HEALTH=$(val data id)
call POST /api/keepalive '{"label":"FTD demo Supabase bad path","url":"'"$UP"'","pingPath":"/rest/v1/missing","pingIntervalHours":72}'
expect_status 201 "POST /api/keepalive (custom path)"; K_BAD=$(val data id)
call GET /api/keepalive
pick 'for(const t of r.data.targets)console.log(`  ${t.label}: mode=${t.pingMode} path=${t.pingPath} every ${t.pingIntervalHours} h, anon key stored=${t.hasAnonKey}, status=${t.status}`)'

step "14. cron trigger: /__scheduled runs the real scheduled() handler"
HTTP_CODE=$(curl -s -m 120 -o "$LOGS/scheduled.out" -w '%{http_code}' -H @"$HDR" "$B/__scheduled?cron=*/15+*+*+*+*")
expect_value 200 "$HTTP_CODE" "/__scheduled?cron=*/15 * * * * ($(head -c 60 "$LOGS/scheduled.out"))"
call GET "/api/watchdog/runs?limit=5"; expect_status 200 "GET /api/watchdog/runs"
expect_value cron "$(val data runs 0 trigger)" "newest run trigger"
expect_value 3 "$(val data runs 0 pings)" "keep-alive targets pinged by the cron run"
expect_value 6 "$(val data runs 0 providersChecked)" "targets polled by the cron run (3 failover targets + 3 pings)"
echo "  $(grep -E '\[watchdog\]' "$LOG" | tail -1)"

step "15. manual watchdog run"
call POST /api/watchdog/run '{}'; expect_status 200 "POST /api/watchdog/run"
expect_value manual "$(val data trigger)" "trigger"
expect_value ok "$(val data status)" "status"
expect_value 3 "$(val data providersChecked)" "failover targets polled"
expect_value 0 "$(val data pings)" "pings (nothing is due right after the cron run)"
pick 'for(const k of r.data.summary.keepalive)console.log(`  keep-alive ${k.label}: ${k.action} - ${k.detail}`)'

step "16. watchdog run history"
call GET "/api/watchdog/runs?limit=5"; expect_status 200 "GET /api/watchdog/runs"
expect_value manual "$(val data runs 0 trigger)" "newest run"
expect_value cron "$(val data runs 1 trigger)" "run before it"
pick 'for(const run of r.data.runs)console.log(`  #${run.id} ${run.ranAt} trigger=${run.trigger} status=${run.status} checked=${run.providersChecked} pings=${run.pings} ${run.durationMs} ms`)'

step "17. keep-alive state after the cron run, then one ping on demand"
call GET /api/keepalive
pick 'for(const t of r.data.targets)console.log(`  ${t.label}: status=${t.status} lastPingAt=${t.lastPingAt} nextPingAt=${t.nextPingAt} latency=${t.lastLatencyMs} ms error=${t.lastError}`)'
call POST "/api/keepalive/$K_REST/ping" '{}'; expect_status 200 "POST /api/keepalive/:id/ping"
expect_value pinged "$(val data outcome action)" "ping outcome"
echo "  $(val data outcome detail)"

step "18. static dashboard served by the same Worker"
HTML=$(curl -s -m 10 "$B/")
if echo "$HTML" | grep -q 'id="root"'; then ok "GET / serves the dashboard ($(echo "$HTML" | grep -o '<title>[^<]*</title>'))"; else fail "GET / does not serve the dashboard"; fi
ASSET=$(echo "$HTML" | grep -oE 'assets/[A-Za-z0-9_-]+\.js' | head -1)
HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$B/$ASSET"); expect_value 200 "$HTTP_CODE" "GET /$ASSET"

step "19. secret absence: the dummy token and anon key never appear in an API response"
ALL=$(for p in /api/connections /api/keepalive /api/failover "/api/failover/$GROUP_ID" /api/shield "/api/shield/status?connectionId=$CF_ID&zoneId=$DEMO_ZONE" /api/watchdog/runs /api/overview /api/audit; do curl -s -m 20 -H @"$HDR" "$B$p"; echo; done)
if echo "$ALL" | grep -qF 'not0a0real0secret' || echo "$ALL" | grep -qF "$DEMO_ANON"; then fail "a raw secret is visible in an API response"; else ok "raw token and anon key appear in none of the 9 responses"; fi

step "20. audit trail written by the Slice 2 engines"
call GET /api/audit
pick 'for(const e of r.data.entries.filter(e=>/^(failover|keepalive)\./.test(e.action)).slice(0,8))console.log(`  ${e.action}: ${e.detail}`)'

if [ "$KEEP" = 1 ]; then
  step "demo rows kept in the local D1 (--keep)"
else
  step "21. delete the demo rows"
  cleanup_demo_rows
  call GET /api/connections; expect_value 0 "$(grep -o 'FTD demo' "$TMP" | wc -l | tr -d ' ')" "demo connections left"
  call GET /api/keepalive; expect_value 0 "$(grep -o 'FTD demo' "$TMP" | wc -l | tr -d ' ')" "demo keep-alive targets left"
  call GET /api/failover; expect_value 0 "$(val data groups length)" "failover groups left"
  # the Auto-Shield configuration of the demo connection went with the connection itself
  call GET /api/shield
  expect_value 0 "$(DEMO_ZONE="$DEMO_ZONE" pick 'console.log(r.data.zones.filter(z=>z.zoneId===process.env.DEMO_ZONE).length)')" "demo Auto-Shield rows left"
fi

stop_servers
WPID=""; SPID=""
if [ "$KEEP" != 1 ]; then remove_demo_shield_rows; fi
echo
echo "=== wrangler dev log: cron sweeps and errors ==="
grep -E '\[watchdog\]' "$LOG" | tail -3 | sed 's/^/  /'
if grep -qiE 'unhandled error|✘ \[ERROR\]' "$LOG"; then echo "  errors in the dev log:"; grep -iE 'unhandled error|✘ \[ERROR\]' "$LOG" | head -5 | sed 's/^/  /'; fi
echo
if [ "$FAILS" = 0 ]; then echo "RESULT: all $CHECKS checks passed"; else echo "RESULT: $FAILS of $CHECKS checks FAILED"; exit 1; fi
