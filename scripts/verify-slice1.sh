#!/usr/bin/env bash
# FTD slice-1 verification: boot `wrangler dev` (workerd + local D1) and curl every endpoint.
set -u
source /home/z/my-project/scripts/ftd-env.sh
LOG="$FTD_ROOT/.ftd/logs/wrangler-dev.log"
mkdir -p "$FTD_ROOT/.ftd/logs"

cd "$FTD_ROOT/apps/api" || exit 1
KEY="ftd-dev-admin-key-0123456789abcdef"
H="X-Admin-Key: $KEY"
B="http://127.0.0.1:8787"

setsid node node_modules/wrangler/bin/wrangler.js dev --port 8787 --ip 127.0.0.1 --test-scheduled > "$LOG" 2>&1 &
WPID=$!
READY=0
for i in $(seq 1 60); do
  if curl -s -o /dev/null -m 2 "$B/api/health"; then READY=1; break; fi
  sleep 1
done
echo "ready=$READY after ${i}s"

echo "=== 1. health (no auth) ==="
curl -s "$B/api/health"; echo

echo "=== 2. auth check: no key (expect 401) ==="
curl -s -w ' [%{http_code}]' "$B/api/connections"; echo

echo "=== 3. auth check: wrong key (expect 401) ==="
curl -s -w ' [%{http_code}]' -H "X-Admin-Key: wrong" "$B/api/connections"; echo

echo "=== 4. login (correct key) ==="
curl -s -w ' [%{http_code}]' -H "$H" "$B/api/login"; echo

echo "=== 5. provider catalog (first 160 chars) ==="
curl -s -H "$H" "$B/api/providers" | head -c 160; echo

echo "=== 6. store provider (Resend) with credentials ==="
RES=$(curl -s -H "$H" -H 'content-type: application/json' -X POST "$B/api/connections" \
  -d '{"providerId":"resend","credentials":{"api_key":"re_live_demo_secret_9876"}}')
echo "$RES"
ID=$(echo "$RES" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).data.id))')
echo "stored id=$ID"

echo "=== 7. masked provider list ==="
curl -s -H "$H" "$B/api/connections"; echo

echo "=== 8. verify stored connection (decrypt + shape check) ==="
curl -s -H "$H" "$B/api/connections/$ID/verify"; echo

echo "=== 9. overview ==="
curl -s -H "$H" "$B/api/overview"; echo

echo "=== 10. audit log ==="
curl -s -H "$H" "$B/api/audit"; echo

echo "=== 11. cron trigger (watchdog stub) ==="
curl -s -H "$H" "$B/__scheduled?cron=*+*+*+*+*"; echo

echo "=== 12. static asset serving (dashboard placeholder) ==="
curl -s -w ' [%{http_code}]' "$B/" | head -c 200; echo

echo "=== 13. secret absence check (raw key must never appear) ==="
ALL=$(curl -s -H "$H" "$B/api/connections"; curl -s -H "$H" "$B/api/overview")
if echo "$ALL" | grep -q 're_live_demo_secret_9876'; then echo "LEAK: raw secret visible"; else echo "OK: raw secret never appears in API responses"; fi

kill -TERM -- "-$WPID" 2>/dev/null
sleep 2
pkill -TERM -f 'bin/workerd' 2>/dev/null
echo "=== wrangler dev log (filtered) ==="
grep -E 'Ready on|ERROR|error' "$LOG" | head -10
