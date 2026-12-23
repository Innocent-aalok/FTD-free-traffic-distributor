#!/usr/bin/env bash
# Layout check of the FTD dashboard in a real browser (agent-browser), without screenshots:
# opens every tab at a desktop and a phone width and measures horizontal overflow, elements
# sticking out of the viewport, clipped text and the settings cells (see scripts/ui-audit.js).
# The dev server must answer on http://127.0.0.1:8787 and the dashboard must be signed in.
set -u
cd "$(dirname "$0")/.." || exit 1
B=http://127.0.0.1:8787
OUT=/tmp/render
mkdir -p "$OUT"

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

for width in 1280 375; do
  agent-browser set viewport "$width" 820 >/dev/null 2>&1
  agent-browser wait 800 >/dev/null 2>&1
  for tab in Overview "Auto-Shield" "DNS Failover" "Keep-Alive & Watchdog"; do
    name=$(echo "$tab" | tr -cd 'A-Za-z' | cut -c1-6)
    echo "=== $tab @ $width ==="
    open_tab "$tab"
    audit
    agent-browser screenshot "$OUT/ui-$name-$width.png" --full >/dev/null 2>&1
  done
done

echo "=== Create group dialog @ 375 ==="
open_tab "DNS Failover"
agent-browser eval "(()=>{const b=[...document.querySelectorAll('main button')].find(b=>b.textContent.trim()==='Create group'); if(b) b.click(); return !!b})()" >/dev/null 2>&1
agent-browser wait 1200 >/dev/null 2>&1
agent-browser eval "JSON.stringify((()=>{const d=document.querySelector('.fixed.inset-0 > div'); const r=d.getBoundingClientRect(); return {dialogWidth: Math.round(r.width), viewport: innerWidth, dialogScrollWidth: d.scrollWidth, dialogClientWidth: d.clientWidth, inputs: d.querySelectorAll('input,select').length, title: d.querySelector('h2').textContent}})())"
agent-browser screenshot "$OUT/ui-dialog-375.png" >/dev/null 2>&1
agent-browser eval "(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Close'); if(b) b.click(); return !!b})()" >/dev/null 2>&1
agent-browser wait 600 >/dev/null 2>&1
agent-browser eval "document.querySelectorAll('.fixed.inset-0').length + ' dialog(s) left open'"
