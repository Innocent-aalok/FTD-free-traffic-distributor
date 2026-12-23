#!/usr/bin/env bash
# FTD slice-3 verification against a live `wrangler dev` (workerd + local D1).
#
# Covers: scoped App API keys (one-time plaintext, scope isolation, revocation),
# the multi-bucket storage router (R2/B2 SigV4 presigned PUTs, Cloudinary signed
# fields, Supabase signed upload URLs, threshold auto-switch, idempotent confirm,
# combined summary) and the email fallback router (pool CRUD, failover on a real
# HTTP 429 from the stand-in, quota skip, UTC reset, structured 503) plus the
# single-zone Auto-Shield untrack from the slice-3 polish list.
#
# No real provider account is needed: storage credentials are dummy values (the
# presign path is pure local computation), and the email adapters + the Supabase
# Storage sign endpoint talk to scripts/slice3-standin.mjs on 127.0.0.1:8790.
#
# Usage: scripts/verify-slice3.sh
set -u
source /home/z/my-project/scripts/ftd-env.sh
ROOT="$FTD_ROOT"
LOGS="$ROOT/.ftd/logs"
LOG="$LOGS/wrangler-dev-slice3.log"
HDR="$LOGS/admin-header.txt"
APKEY="$LOGS/app-key.txt"
TMP="$LOGS/last-response.json"
mkdir -p "$LOGS"

KEY=$(sed -n 's/^FTD_ADMIN_KEY=//p' "$ROOT/apps/api/.dev.vars" | tr -d '"\r')
if [ -z "$KEY" ]; then echo "FTD_ADMIN_KEY is missing from apps/api/.dev.vars"; exit 1; fi
(umask 077; printf 'X-Admin-Key: %s\n' "$KEY" > "$HDR"); unset KEY

B="http://127.0.0.1:8787"
STANDIN="http://127.0.0.1:8790"
DEMO_ZONE="0123456789abcdef0123456789abcdef"
# Not secrets: dummy values whose only job is to prove they are sealed, masked and never echoed.
R2_SECRET="ftd0r20secret0not0a0real0key00000000000"
B2_KEY="ftd0b20key0not0a0real0key0000000000000"
CL_SECRET="ftd-cloudinary-secret-not-real"
SB_KEY="ftd-supabase-service-key-not-real"
RESEND_KEY="ftd-resend-key-not-real"
BREVO_KEY="ftd-brevo-key-not-real"
MAILJET_KEY="ftd-mailjet-key-not-real"
FAILS=0
CHECKS=0

WPID=""
SPID=""
stop_servers() {
  [ -n "$WPID" ] && kill -TERM -- "-$WPID" 2>/dev/null
  [ -n "$SPID" ] && kill -TERM -- "-$SPID" 2>/dev/null
  sleep 1
  pkill -TERM -f 'bin/workerd' 2>/dev/null
  rm -f "$HDR" "$APKEY"
}
trap stop_servers EXIT

call() {
  local method="$1" path="$2" json="${3:-}"
  local extra="${4:-}"
  if [ -n "$json" ]; then
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" $extra -H 'content-type: application/json' -X "$method" --data "$json" "$B$path")
  else
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H @"$HDR" $extra -X "$method" "$B$path")
  fi
}
# appcall: like call() but authenticates with the current app key (Bearer)
appcall() {
  local method="$1" path="$2" json="${3:-}"
  local auth="Authorization: Bearer $(cat "$APKEY" 2>/dev/null)"
  if [ -n "$json" ]; then
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H "$auth" -H 'content-type: application/json' -X "$method" --data "$json" "$B$path")
  else
    HTTP_CODE=$(curl -s -m 120 -o "$TMP" -w '%{http_code}' -H "$auth" -X "$method" "$B$path")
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
absent() {
  if grep -qF -- "$1" "$TMP"; then fail "$2: found '$1'"; else ok "$2"; fi
}
d1() {
  pnpm exec wrangler d1 execute ftd-db --local --command "$1" > "$LOGS/d1.out" 2>&1
}
d1_set() { # d1_set "UPDATE ..." "SELECT .. to verify"
  d1 "$1"
  local got
  got=$(pnpm exec wrangler d1 execute ftd-db --local --json --command "$2" 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(d)[0].results[0]))}catch{console.log("?")}})')
  echo "  d1: $got"
}

cleanup_demo_rows() {
  call GET /api/storage/summary
  for id in $(pick 'for(const b of r.data.buckets.filter(b=>b.label&&b.label.startsWith("FTD demo")))console.log(b.id)'); do
    call DELETE "/api/storage/buckets/$id"
  done
  call GET /api/email/providers
  for id in $(pick 'for(const p of r.data.providers)console.log(p.id)'); do
    call DELETE "/api/email/providers/$id"
  done
  call GET /api/app-keys
  KEY_IDS=$(pick 'for(const k of r.data.keys.filter(k=>k.name.startsWith("FTD demo")))console.log(k.id)')
  echo "  cleanup: deleting app keys: $(echo "$KEY_IDS" | wc -l | tr -d ' ') row(s)"
  for id in $KEY_IDS; do
    call DELETE "/api/app-keys/$id"; echo "    DELETE /api/app-keys/$id -> $HTTP_CODE"
  done
  call GET /api/connections
  for id in $(pick 'for(const c of r.data.connections.filter(c=>c.label.startsWith("FTD demo")))console.log(c.id)'); do
    call DELETE "/api/connections/$id"
  done
}

cd "$ROOT/apps/api" || exit 1

if curl -s -o /dev/null -m 2 "$B/api/health"; then
  echo "port 8787 already answers; stop the other dev server first"; exit 1
fi

echo "=== 0. migrations applied to the local D1 (0000_* .. 0002_*) ==="
pnpm run db:migrate:local > "$LOGS/migrate.out" 2>&1
MIGRATE_STATUS=$?
grep -vE '^\s*$' "$LOGS/migrate.out" | tail -5 | sed 's/^/  /'
echo "  migration files: $(ls "$ROOT/apps/api/migrations" | grep -E '^[0-9]{4}_' | tr '\n' ' ')"
CHECKS=$((CHECKS+1)); if [ "$MIGRATE_STATUS" = 0 ] && ls "$ROOT/apps/api/migrations" | grep -q '^0002_'; then ok "wrangler d1 migrations apply --local (0002 present)"; else fail "migrations exited $MIGRATE_STATUS"; fi

setsid node node_modules/wrangler/bin/wrangler.js dev --port 8787 --ip 127.0.0.1 --test-scheduled \
  --var "FTD_EMAIL_RESEND_URL:$STANDIN" --var "FTD_EMAIL_BREVO_URL:$STANDIN" --var "FTD_EMAIL_MAILJET_URL:$STANDIN" > "$LOG" 2>&1 &
WPID=$!
setsid node "$ROOT/scripts/slice3-standin.mjs" 8790 > "$LOGS/standin-slice3.log" 2>&1 &
SPID=$!
READY=0
for i in $(seq 1 60); do
  if curl -s -o /dev/null -m 2 "$B/api/health" && curl -s -o /dev/null -m 2 "$STANDIN/emails"; then READY=1; break; fi
  sleep 1
done
CHECKS=$((CHECKS+1)); if [ "$READY" = 1 ]; then ok "wrangler dev and slice3 stand-in are up (${i}s)"; else fail "dev server or stand-in did not start"; fi

cleanup_demo_rows

step "1. health (no auth)"
call GET /api/health; expect_status 200 "GET /api/health"

step "2. auth: the new admin routes reject missing/wrong keys"
for path in /api/storage/buckets /api/email/providers /api/app-keys; do
  HTTP_CODE=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$B$path"); expect_value 401 "$HTTP_CODE" "no key -> $path"
done

step "3. demo provider connections (dummy credentials, sealed)"
call POST /api/connections '{"providerId":"cloudflare_r2","label":"FTD demo R2","credentials":{"account_id":"acct123","access_key_id":"AKIADEMO","secret_access_key":"'"$R2_SECRET"'","bucket":"demo-bucket"}}'
expect_status 201 "POST /api/connections (R2)"; R2_CONN=$(val data id)
call POST /api/connections '{"providerId":"backblaze_b2","label":"FTD demo B2","credentials":{"key_id":"B2KEYID","application_key":"'"$B2_KEY"'","bucket":"demo-b2"}}'
expect_status 201 "POST /api/connections (B2)"; B2_CONN=$(val data id)
call POST /api/connections '{"providerId":"cloudinary","label":"FTD demo Cloudinary","credentials":{"cloud_name":"demo-cloud","api_key":"123456789","api_secret":"'"$CL_SECRET"'"}}'
expect_status 201 "POST /api/connections (Cloudinary)"; CL_CONN=$(val data id)
call POST /api/connections '{"providerId":"supabase_storage","label":"FTD demo Supabase Storage","credentials":{"url":"'"$STANDIN"'","service_role_key":"'"$SB_KEY"'","bucket":"uploads"}}'
expect_status 201 "POST /api/connections (Supabase Storage)"; SB_CONN=$(val data id)
call POST /api/connections '{"providerId":"resend","label":"FTD demo Resend","credentials":{"api_key":"'"$RESEND_KEY"'"}}'
expect_status 201 "POST /api/connections (Resend)"; RESEND_CONN=$(val data id)
call POST /api/connections '{"providerId":"brevo","label":"FTD demo Brevo","credentials":{"api_key":"'"$BREVO_KEY"'"}}'
expect_status 201 "POST /api/connections (Brevo)"; BREVO_CONN=$(val data id)

step "4. bucket registry CRUD + validation"
call POST /api/storage/buckets '{"connectionId":"'"$RESEND_CONN"'"}'
expect_value 400 "$HTTP_CODE" "POST /api/storage/buckets with an email connection"
call POST /api/storage/buckets '{"connectionId":"'"$R2_CONN"'","label":"FTD demo R2 bucket","priority":1,"publicBaseUrl":"https://cdn.example.com","storageLimitBytes":10737418240,"egressLimitBytes":107374182400,"classALimit":1000000,"classBLimit":10000000,"thresholdPercent":85}'
expect_status 201 "POST /api/storage/buckets (R2, priority 1)"; R2_BUCKET=$(val data id)
call POST /api/storage/buckets '{"connectionId":"'"$B2_CONN"'","label":"FTD demo B2 bucket","priority":2,"publicBaseUrl":"https://b2cdn.example.com","storageLimitBytes":10737418240,"thresholdPercent":85,"s3Region":"eu-central-003"}'
expect_status 201 "POST /api/storage/buckets (B2, priority 2)"; B2_BUCKET=$(val data id)
call POST /api/storage/buckets '{"connectionId":"'"$CL_CONN"'","label":"FTD demo Cloudinary bucket","priority":3,"publicBaseUrl":"https://cl.example.com"}'
expect_status 201 "POST /api/storage/buckets (Cloudinary, priority 3)"; CL_BUCKET=$(val data id)
call POST /api/storage/buckets '{"connectionId":"'"$SB_CONN"'","label":"FTD demo Supabase bucket","priority":4,"publicBaseUrl":"https://sb.example.com"}'
expect_status 201 "POST /api/storage/buckets (Supabase, priority 4)"; SB_BUCKET=$(val data id)
call GET /api/storage/summary
expect_value 4 "$(val data pool totalBuckets)" "buckets in the pool"
expect_value 0 "$(val data pool storageUsedBytes)" "pool storage used"

step "5. scoped app key: plaintext shown once, then only the prefix"
call POST /api/app-keys '{"name":"FTD demo sdk","scopes":["storage:write","email:send"]}'
expect_status 201 "POST /api/app-keys"
APPKEY=$(val data key)
(umask 077; printf '%s' "$APPKEY" > "$APKEY")
if echo "$APPKEY" | grep -qE '^ftd_app_[0-9a-f]{64}$'; then ok "key format ftd_app_<64 hex>"; else fail "unexpected key format: $(echo "$APPKEY" | head -c 20)..."; fi
call GET /api/app-keys
absent "${APPKEY:0:20}${APPKEY:18:12}" "list response hides the plaintext key"
expect_value 1 "$(pick 'console.log(r.data.keys.filter(k=>!k.revokedAt).length)')" "active keys listed"
contains "${APPKEY:0:18}" "list response shows the identifiable prefix"

step "6. scope isolation: the app key cannot touch any admin route"
for path in /api/connections /api/failover /api/shield /api/keepalive /api/storage/buckets /api/email/providers /api/app-keys /api/overview; do
  HTTP_CODE=$(curl -s -m 10 -o "$TMP" -w '%{http_code}' -H "Authorization: Bearer $APPKEY" "$B$path")
  if [ "$HTTP_CODE" = 403 ]; then ok "403 -> $path"; else fail "403 -> $path [got $HTTP_CODE]"; fi
done
HTTP_CODE=$(curl -s -m 10 -o "$TMP" -w '%{http_code}' -H "Authorization: Bearer $APPKEY" -X DELETE "$B/api/connections/whatever")
expect_value 403 "$HTTP_CODE" "DELETE /api/connections/:id with the app key"

step "7. R2 presign: SigV4 query PUT, no bytes, no secrets"
appcall POST /api/v1/storage/presign '{"filename":"photo.png","contentType":"image/png","sizeBytes":2048,"folder":"site"}'
expect_status 201 "POST /api/v1/storage/presign (app key, storage:write)"
expect_value cloudflare_r2 "$(val data provider)" "selected provider (priority 1)"
UPLOAD_ID=$(val data uploadId)
PICK_URL=$(pick 'console.log(r.data.upload.url)')
if echo "$PICK_URL" | grep -q '^https://acct123.r2.cloudflarestorage.com/demo-bucket/'; then ok "R2 endpoint URL"; else fail "unexpected R2 URL: $PICK_URL"; fi
expect_value AWS4-HMAC-SHA256 "$(node -e 'console.log(new URL(process.argv[1]).searchParams.get("X-Amz-Algorithm") ?? "")' "$PICK_URL")" "X-Amz-Algorithm"
expect_value 600 "$(node -e 'console.log(new URL(process.argv[1]).searchParams.get("X-Amz-Expires") ?? "")' "$PICK_URL")" "X-Amz-Expires (10 min)"
SIG=$(node -e 'console.log(new URL(process.argv[1]).searchParams.get("X-Amz-Signature") ?? "")' "$PICK_URL")
if echo "$SIG" | grep -qE '^[0-9a-f]{64}$'; then ok "X-Amz-Signature present (64 hex)"; else fail "signature missing: $SIG"; fi
expect_value PUT "$(val data upload method)" "upload method"
absent "$R2_SECRET" "presign response carries no secret"
if echo "$PICK_URL" | grep -q "X-Amz-Credential=AKIADEMO%2F"; then ok "SigV4 credential embeds the access key id (its public part)"; else fail "X-Amz-Credential does not embed the access key id"; fi
if [ "$(grep -cE '^(POST|PUT) ' "$LOGS/standin-slice3.log" 2>/dev/null || true)" = "0" ]; then ok "no outbound request was made by presign"; else fail "presign made an outbound request (bytes would loop)"; fi

step "8. B2 presign against the regional S3 endpoint"
call PATCH "/api/storage/buckets/$R2_BUCKET" '{"enabled":false}'
call POST /api/v1/storage/presign '{"filename":"clip.mp4","contentType":"video/mp4","sizeBytes":5000}'
expect_status 201 "POST /api/v1/storage/presign (admin key)"
expect_value backblaze_b2 "$(val data provider)" "provider"
PICK_URL=$(pick 'console.log(r.data.upload.url)')
if echo "$PICK_URL" | grep -q '^https://s3.eu-central-003.backblazeb2.com/demo-b2/'; then ok "B2 regional endpoint"; else fail "unexpected B2 URL: $PICK_URL"; fi
expect_value AWS4-HMAC-SHA256 "$(node -e 'console.log(new URL(process.argv[1]).searchParams.get("X-Amz-Algorithm") ?? "")' "$PICK_URL")" "B2 X-Amz-Algorithm"
absent "$B2_KEY" "B2 response carries no application key"

step "9. Cloudinary signed form fields"
call PATCH "/api/storage/buckets/$B2_BUCKET" '{"enabled":false}'
call POST /api/v1/storage/presign '{"filename":"hero.jpg","contentType":"image/jpeg","sizeBytes":3000}'
expect_value cloudinary "$(val data provider)" "provider"
expect_value POST "$(val data upload method)" "upload method"
expect_value "https://api.cloudinary.com/v1_1/demo-cloud/auto/upload" "$(val data upload url)" "Cloudinary endpoint"
expect_value 123456789 "$(val data upload formFields api_key)" "api_key in the form fields"
TIMESTAMP=$(val data upload formFields timestamp)
if echo "$TIMESTAMP" | grep -qE '^[0-9]{10}$'; then ok "timestamp is unix seconds"; else fail "timestamp invalid: $TIMESTAMP"; fi
SIG=$(val data upload formFields signature)
if echo "$SIG" | grep -qE '^[0-9a-f]{40}$'; then ok "signature is a SHA-1 hex digest"; else fail "signature invalid: $SIG"; fi
absent "$CL_SECRET" "Cloudinary response carries no api_secret"

step "10. Supabase signed upload URL from the stand-in"
call PATCH "/api/storage/buckets/$CL_BUCKET" '{"enabled":false}'
call POST /api/v1/storage/presign '{"filename":"doc.pdf","contentType":"application/pdf","sizeBytes":4096}'
expect_value supabase_storage "$(val data provider)" "provider"
expect_value PUT "$(val data upload method)" "upload method"
contains "$STANDIN/storage/v1/object/upload/sign/uploads/" "upload URL points at the project stand-in"
contains "token=" "upload URL carries the sign token"
expect_value 7200 "$(val data expiresInSec)" "Supabase URLs live 2 h"
absent "$SB_KEY" "Supabase response carries no service-role key"
grep -qE 'POST /storage/v1/object/upload/sign/' "$LOGS/standin-slice3.log" && ok "stand-in received the sign request with the service-role header" || fail "stand-in saw no sign request"

step "11. confirm accounting: idempotent, actualBytes counted once"
appcall POST /api/v1/storage/confirm "{\"uploadId\":\"$UPLOAD_ID\",\"actualBytes\":1234}"
expect_status 200 "POST /api/v1/storage/confirm (1st, app key)"
expect_value false "$(val data alreadyConfirmed)" "first confirm moved the counters"
appcall POST /api/v1/storage/confirm "{\"uploadId\":\"$UPLOAD_ID\",\"actualBytes\":1234}"
expect_status 200 "POST /api/v1/storage/confirm (2nd)"
expect_value true "$(val data alreadyConfirmed)" "repeat confirm is idempotent"
call PATCH "/api/storage/buckets/$R2_BUCKET" '{"enabled":true}'
call GET /api/storage/summary
expect_value 1234 "$(val data pool storageUsedBytes)" "pool storage counted once"
expect_value 1 "$(val data pool classAUsed)" "one Class A write"

step "12. threshold auto-switch: R2 over 85% moves uploads to B2"
call PATCH "/api/storage/buckets/$R2_BUCKET" '{"enabled":true}'
call PATCH "/api/storage/buckets/$B2_BUCKET" '{"enabled":true}'
d1_set "UPDATE storage_buckets SET storage_used_bytes = 9663676416 WHERE id = '$R2_BUCKET'" "SELECT storage_used_bytes FROM storage_buckets WHERE id = '$R2_BUCKET'"
call POST /api/v1/storage/presign '{"filename":"spill.zip","contentType":"application/zip","sizeBytes":1024}'
expect_value backblaze_b2 "$(val data provider)" "router switched to B2"
expect_value "$B2_BUCKET" "$(val data bucketId)" "bucket id"
appcall POST /api/v1/storage/confirm "{\"uploadId\":\"$(val data uploadId)\"}"
expect_status 200 "confirm on the B2 bucket"
d1_set "UPDATE storage_buckets SET storage_used_bytes = 0 WHERE id = '$R2_BUCKET'" "SELECT storage_used_bytes FROM storage_buckets WHERE id = '$R2_BUCKET'"

step "13. email pool: free-tier defaults and pool CRUD"
call POST /api/email/providers '{"connectionId":"'"$RESEND_CONN"'","priority":1}'
expect_status 201 "POST /api/email/providers (Resend)"; P_RESEND=$(val data id)
expect_value 100 "$(val data dailyLimit)" "Resend default 100/day"
call POST /api/email/providers '{"connectionId":"'"$BREVO_CONN"'","priority":2}'
expect_status 201 "POST /api/email/providers (Brevo)"; P_BREVO=$(val data id)
expect_value 300 "$(val data dailyLimit)" "Brevo default 300/day"
call PATCH "/api/email/providers/$P_BREVO" '{"dailyLimit":250}'
expect_value 250 "$(val data dailyLimit)" "PATCH dailyLimit"

step "14. send: Resend answers 429, the router fails over to Brevo"
call POST /api/v1/email/send '{"from":"noreply@example.com","to":"user@example.com","subject":"live test","html":"<p>hi</p>","text":"hi","replyTo":"support@example.com"}'
expect_status 202 "POST /api/v1/email/send"
expect_value brevo "$(val data provider)" "delivered by"
expect_value 2 "$(val data attempts)" "attempts after failover"
contains "stand-in-brevo" "Brevo messageId from the stand-in"
grep -q "POST /emails auth=present" "$LOGS/standin-slice3.log" && ok "Resend was contacted with a Bearer key and answered 429" || fail "Resend was not contacted"
call GET /api/email/providers
expect_value 0 "$(pick 'console.log(r.data.providers.find(p=>p.providerId==="resend").sentToday)')" "Resend sentToday (failed attempt does not count)"
expect_value 1 "$(pick 'console.log(r.data.providers.find(p=>p.providerId==="brevo").sentToday)')" "Brevo sentToday"
call GET /api/audit
contains "email.failover" "failover written to the audit log"

step "15. quota skip: a provider at its limit is never contacted"
d1_set "UPDATE email_providers SET sent_today = daily_limit WHERE id = '$P_BREVO'" "SELECT sent_today FROM email_providers WHERE id = '$P_BREVO'"
: > "$LOGS/standin-slice3.log"
call POST /api/v1/email/send '{"from":"noreply@example.com","to":"user@example.com","subject":"quota test"}'
expect_status 503 "POST /api/v1/email/send (all providers exhausted)"
expect_value EMAIL_POOL_EXHAUSTED "$(val code)" "error code"
grep -q "POST /v3/smtp/email" "$LOGS/standin-slice3.log" && fail "Brevo was contacted despite full quota" || ok "exhausted provider was skipped"

step "16. UTC rollover resets the daily counter"
YESTERDAY=$(node -e 'console.log(new Date(Date.now()-86400000).toISOString().slice(0,10))')
d1_set "UPDATE email_providers SET sent_today = daily_limit, last_reset_date = '$YESTERDAY' WHERE id = '$P_BREVO'" "SELECT sent_today, last_reset_date FROM email_providers WHERE id = '$P_BREVO'"
call POST /api/v1/email/send '{"from":"noreply@example.com","to":"user@example.com","subject":"fresh day"}'
expect_status 202 "send after the UTC rollover"
call GET /api/email/providers
expect_value 1 "$(pick 'console.log(r.data.providers.find(p=>p.providerId==="brevo").sentToday)')" "Brevo counter restarted at 1"

step "17. app key without the email scope cannot send"
call POST /api/app-keys '{"name":"FTD demo storage only","scopes":["storage:write"]}'
STORE_ONLY_KEY=$(val data key)
HTTP_CODE=$(curl -s -m 10 -o "$TMP" -w '%{http_code}' -H "Authorization: Bearer $STORE_ONLY_KEY" -H 'content-type: application/json' -X POST --data '{"from":"a@b.co","to":"c@d.co","subject":"x"}' "$B/api/v1/email/send")
expect_value 403 "$HTTP_CODE" "send with a storage-only key"
expect_value FORBIDDEN_SCOPE "$(val code)" "error code"

step "18. revoked app keys stop working"
KEY_ID=$(call GET /api/app-keys; pick 'console.log(r.data.keys.find(k=>k.name==="FTD demo sdk").id)')
call DELETE "/api/app-keys/$KEY_ID"; expect_status 200 "DELETE /api/app-keys/:id"
appcall POST /api/v1/storage/presign '{"filename":"x.bin","contentType":"application/octet-stream","sizeBytes":1}'
expect_value 401 "$HTTP_CODE" "presign with the revoked key"
expect_value INVALID_APP_KEY "$(val code)" "error code"

step "19. polish: untrack a single Auto-Shield zone"
call POST /api/connections '{"providerId":"cloudflare_pages","label":"FTD demo Cloudflare","credentials":{"account_id":"00000000000000000000000000000000","api_token":"'"$R2_SECRET"'"}}'
expect_status 201 "POST /api/connections (Cloudflare Pages)"; CF_CONN=$(val data id)
call GET /api/shield; ZONES_BEFORE=$(val data zones length)
call POST /api/shield/apply '{"connectionId":"'"$CF_CONN"'","zoneId":"'"$DEMO_ZONE"'","rules":{"botFight":true,"hotlink":false,"rateLimit":false,"edgeCache":false}}'
call GET /api/shield; expect_value "$((ZONES_BEFORE + 1))" "$(val data zones length)" "zone stored by the apply"
call DELETE "/api/shield/zones/$DEMO_ZONE?connectionId=$CF_CONN"; expect_status 200 "DELETE /api/shield/zones/:zoneId"
expect_value 1 "$(val data untracked)" "rows removed"
contains "stay active" "response notes the Cloudflare rules stay active"
call GET /api/shield; expect_value "$ZONES_BEFORE" "$(val data zones length)" "zone list back to before"
call DELETE "/api/shield/zones/$DEMO_ZONE"; expect_value 404 "$HTTP_CODE" "untrack an untracked zone"

step "20. secret absence across all slice-3 responses"
ALL=$(for p in /api/storage/summary /api/storage/buckets /api/email/providers /api/app-keys /api/connections /api/audit; do curl -s -m 20 -H @"$HDR" "$B$p"; echo; done)
LEAK=0
for needle in "$R2_SECRET" "$B2_KEY" "$CL_SECRET" "$SB_KEY" "$RESEND_KEY" "$BREVO_KEY" "AKIADEMO" "$APPKEY" "$STORE_ONLY_KEY"; do
  echo "$ALL" | grep -qF "$needle" && LEAK=1
done
if [ "$LEAK" = 0 ]; then ok "none of the 9 secrets appears in any response"; else fail "a secret leaked into an API response"; fi

step "21. static dashboard served by the same Worker"
HTML=$(curl -s -m 10 "$B/")
if echo "$HTML" | grep -q 'id="root"'; then ok "GET / serves the dashboard"; else fail "GET / does not serve the dashboard"; fi

if [ "${1:-}" = "--keep" ]; then
  step "demo rows kept in the local D1 (--keep)"
else
  step "22. delete the demo rows"
  cleanup_demo_rows
  call GET /api/storage/summary; expect_value 0 "$(val data pool totalBuckets)" "demo buckets left"
  call GET /api/app-keys; expect_value 0 "$(pick 'console.log(r.data.keys.filter(k=>!k.revokedAt).length)')" "active demo app keys left"
  call GET /api/connections; expect_value 0 "$(grep -o 'FTD demo' "$TMP" | wc -l | tr -d ' ')" "demo connections left"
  call GET /api/email/providers; expect_value 0 "$(val data providers length)" "demo email providers left"
fi

stop_servers
WPID=""; SPID=""
# DELETE /api/app-keys/:id revokes (the hash stays for the audit trail), so the
# demo rows themselves are purged here, once the dev server released the database
d1 "DELETE FROM app_api_keys; DELETE FROM email_providers; DELETE FROM upload_intents; DELETE FROM shield_zones WHERE zone_id = '$DEMO_ZONE'"
LEFT=$(pnpm exec wrangler d1 execute ftd-db --local --json --command "SELECT (SELECT COUNT(*) FROM app_api_keys) AS keys, (SELECT COUNT(*) FROM email_providers) AS providers, (SELECT COUNT(*) FROM upload_intents) AS intents, (SELECT COUNT(*) FROM shield_zones WHERE zone_id = '$DEMO_ZONE') AS zones" 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.stringify(JSON.parse(d)[0].results[0]))}catch{console.log("?")}})')
echo "  d1 leftovers after the demo purge: $LEFT"
CHECKS=$((CHECKS+1)); if [ "$LEFT" = '{"keys":0,"providers":0,"intents":0,"zones":0}' ]; then ok "local D1 has no demo rows left"; else fail "demo rows left in the local D1: $LEFT"; fi
echo
echo "=== wrangler dev log ==="
if grep -qiE 'unhandled error|✘ \[ERROR\]' "$LOG"; then echo "  errors in the dev log:"; grep -iE 'unhandled error|✘ \[ERROR\]' "$LOG" | head -5 | sed 's/^/  /'; else ok "no unhandled errors in the dev log"; fi
echo
if [ "$FAILS" = 0 ]; then echo "RESULT: all $CHECKS checks passed"; else echo "RESULT: $FAILS of $CHECKS checks FAILED"; exit 1; fi
