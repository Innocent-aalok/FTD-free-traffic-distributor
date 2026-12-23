#!/usr/bin/env python3
"""Prints the JSON of scripts/ui-audit.js (piped on stdin) as short lines."""
import json
import sys

raw = sys.stdin.read().strip()
data = json.loads(json.loads(raw)) if raw.startswith('"') else json.loads(raw)
cells = " | ".join(f"{c['text'][:18]} {c['left']}-{c['right']}" for c in data["cells"][:6])
print(f"pageWidth {data['pageWidth']} (viewport {data['viewport']}), height {data['pageHeight']}, sticky {data['sticky']}, clipped {data['clipped']}")
print(f"   h2/h3: {data['headings']}")
if cells:
    print(f"   cells: {cells}")
