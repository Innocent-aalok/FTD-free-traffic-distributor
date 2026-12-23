#!/usr/bin/env bash
# Layout check of the FTD dashboard (slice-3 tabs) in a real browser (agent-browser), without
# screenshots: opens every tab at a desktop and a phone width and measures horizontal overflow,
# elements sticking out of the viewport, clipped text and the labelled settings cells
# (see scripts/ui-audit.js). Starts its own wrangler dev on 8787 and signs in with the admin key.
set -u
cd "$(dirname "$0")/.." || exit 1
source scripts/ftd-env.sh
B=http://127.0.0.1:8787
OUT=/tmp/render
mkdir -p "$OUT"

KEY=$(sed -n 's/^FTD_ADMIN_KEY=//p' apps/api/.dev.vars | tr -d '"\r')
[ -n "$KEY" ] || { echo "FTD_ADMIN_KEY missing"; exit 1; }

if curl -s -o /dev/null -m 2 "$B/api/health"; then
  echo "port 8787 already answers; stop the other dev server first"; exit 1
fi

ROOT=/home/z/my-project
cd "$ROOT/apps/api" || exit 1
pnpm run db:migrate:local > /dev/null 2>&1
setsid node node_modules/wrangler/bin/wrangler.js dev --port 8787 --ip 127.0.0.1 > /home/z/my-project/.ftd/logs/wrangler-dev-ui.log 2>&1 &
WPID=$!
trap 'kill -TERM -- "-$WPID" 2>/dev/null; sleep 1; pkill -TERM -f "bin/workerd" 2>/dev/null' EXIT
for i in $(seq 1 60); do
  curl -s -o /dev/null -m 2 "$B/api/health" && break
  sleep 1
done
curl -s -o /dev/null -m 2 "$B/api/health" || { echo "dev server did not start"; exit 1; }
cd "$ROOT" || exit 1

# seed demo rows so the new tabs render with real cards, bars and tables
HDR=$(mktemp); chmod 600 "$HDR"; printf 'X-Admin-Key: %s\n' "$KEY" > "$HDR"
seed() { curl -s -m 20 -o /dev/null -H @"$HDR" -H 'content-type: application/json' -X "$1" --data "$3" "$B$2"; }
seed POST /api/connections '{"providerId":"cloudflare_r2","label":"FTD demo R2","credentials":{"account_id":"acct123","access_key_id":"AKIADEMO","secret_access_key":"ftd-demo-secret-not-real","bucket":"demo-bucket"}}'
R2_CONN=$(curl -s -H @"$HDR" "$B/api/connections" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{console.log(JSON.parse(d).data.connections.find(c=>c.label==="FTD demo R2").id)})')
seed POST /api/connections '{"providerId":"resend","label":"FTD demo Resend","credentials":{"api_key":"re_demo"}}'
RESEND_CONN=$(curl -s -H @"$HDR" "$B/api/connections" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{console.log(JSON.parse(d).data.connections.find(c=>c.label==="FTD demo Resend").id)})')
seed POST /api/connections '{"providerId":"brevo","label":"FTD demo Brevo","credentials":{"api_key":"xkeysib-demo"}}'
BREVO_CONN=$(curl -s -H @"$HDR" "$B/api/connections" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{console.log(JSON.parse(d).data.connections.find(c=>c.label==="FTD demo Brevo").id)})')
seed POST /api/storage/buckets '{"connectionId":"'"$R2_CONN"'","label":"Demo primary","priority":1,"publicBaseUrl":"https://cdn.example.com","storageLimitBytes":10737418240,"egressLimitBytes":107374182400,"classALimit":1000000,"classBLimit":10000000,"thresholdPercent":85}'
seed POST /api/email/providers '{"connectionId":"'"$RESEND_CONN"'","priority":1}'
seed POST /api/email/providers '{"connectionId":"'"$BREVO_CONN"'","priority":2}'
seed POST /api/app-keys '{"name":"FTD demo sdk","scopes":["storage:write","email:send"]}'

audit() {
  agent-browser eval "$(cat scripts/ui-audit.js)" | python3 -I scripts/ui-audit-report.py
}

open_tab() {
  agent-browser eval "(()=>{const b=[...document.querySelectorAll('nav button')].find(b=>b.textContent.trim()==='$1'); if(b) b.click(); return !!b})()" >/dev/null 2>&1
  agent-browser wait 3000 >/dev/null 2>&1
}

agent-browser set viewport 1280 900 >/dev/null 2>&1
agent-browser open "$B/" >/dev/null 2>&1
agent-browser wait 2500 >/dev/null 2>&1
# sign in: store the admin key like the dashboard does, then reload
agent-browser eval "localStorage.setItem('ftd-admin-key', '$KEY'); 'stored'" >/dev/null 2>&1
agent-browser open "$B/" >/dev/null 2>&1
agent-browser wait 3000 >/dev/null 2>&1
SIGNED_IN=$(agent-browser eval "document.body.innerText.includes('Sign out') ? 'yes' : 'no'" 2>/dev/null | tail -1)
echo "signed in: $SIGNED_IN"

for width in 1280 375; do
  agent-browser set viewport "$width" 820 >/dev/null 2>&1
  agent-browser wait 800 >/dev/null 2>&1
  for tab in "Overview" "Storage Hub" "Email Router" "SDK & Keys" "Site Scanner" "Auto-Shield" "DNS Failover" "Keep-Alive & Watchdog"; do
    name=$(echo "$tab" | tr -cd 'A-Za-z' | cut -c1-8)
    echo "=== $tab @ $width ==="
    open_tab "$tab"
    audit
    agent-browser screenshot "$OUT/ui-$name-$width.png" --full >/dev/null 2>&1
  done
done

echo "=== Add bucket dialog @ 375 ==="
open_tab "Storage Hub"
agent-browser eval "(()=>{const b=[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Add bucket'); if(b) b.click(); return !!b})()" >/dev/null 2>&1
agent-browser wait 1200 >/dev/null 2>&1
agent-browser eval "JSON.stringify((()=>{const d=document.querySelector('.fixed.inset-0 > div'); if(!d) return {dialog: 'not open (no connections yet)'}; const r=d.getBoundingClientRect(); return {dialogWidth: Math.round(r.width), viewport: innerWidth, inputs: d.querySelectorAll('input,select').length, title: d.querySelector('h2') ? d.querySelector('h2').textContent : ''}})())" 2>/dev/null
agent-browser eval "(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Close'); if(b) b.click(); return !!b})()" >/dev/null 2>&1

echo "=== Create key dialog @ 375 ==="
open_tab "SDK & Keys"
agent-browser eval "(()=>{const b=[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Create key'); if(b) b.click(); return !!b})()" >/dev/null 2>&1
agent-browser wait 1200 >/dev/null 2>&1
agent-browser eval "JSON.stringify((()=>{const d=document.querySelector('.fixed.inset-0 > div'); if(!d) return {dialog: 'not open'}; const r=d.getBoundingClientRect(); return {dialogWidth: Math.round(r.width), viewport: innerWidth, checkboxes: d.querySelectorAll('input[type=checkbox]').length, title: d.querySelector('h2') ? d.querySelector('h2').textContent : ''}})())" 2>/dev/null
agent-browser eval "(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Close'); if(b) b.click(); return !!b})()" >/dev/null 2>&1

echo "=== dialogs left open ==="
agent-browser eval "document.querySelectorAll('.fixed.inset-0').length + ' dialog(s) left open'"

# remove the demo rows: API revokes/relinks first, the rest is purged after the server stopped
for path in /api/storage/summary /api/email/providers /api/app-keys /api/connections; do :; done
for id in $(curl -s -H @"$HDR" "$B/api/storage/summary" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const b of JSON.parse(d).data.buckets)console.log(b.id)})'); do
  curl -s -o /dev/null -H @"$HDR" -X DELETE "$B/api/storage/buckets/$id"
done
for id in $(curl -s -H @"$HDR" "$B/api/email/providers" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const p of JSON.parse(d).data.providers)console.log(p.id)})'); do
  curl -s -o /dev/null -H @"$HDR" -X DELETE "$B/api/email/providers/$id"
done
for id in $(curl -s -H @"$HDR" "$B/api/app-keys" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const k of JSON.parse(d).data.keys)console.log(k.id)})'); do
  curl -s -o /dev/null -H @"$HDR" -X DELETE "$B/api/app-keys/$id"
done
for id in $(curl -s -H @"$HDR" "$B/api/connections" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{for(const c of JSON.parse(d).data.connections.filter(c=>c.label.startsWith("FTD demo")))console.log(c.id)})'); do
  curl -s -o /dev/null -H @"$HDR" -X DELETE "$B/api/connections/$id"
done
rm -f "$HDR"
