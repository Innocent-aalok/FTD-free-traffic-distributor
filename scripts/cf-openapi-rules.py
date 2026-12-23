#!/usr/bin/env python3
"""Print the rule variants (action enum + parameter fields) accepted by the Cloudflare
zone ruleset entrypoint update and ruleset-rule create endpoints, straight from the
official openapi.json. Used to build valid rate-limit and cache-rule payloads.

Usage: python3 -I scripts/cf-openapi-rules.py <openapi.json>
"""
import json
import sys


def main():
    with open(sys.argv[1], encoding="utf-8") as fh:
        spec = json.load(fh)

    def deref(n):
        while isinstance(n, dict) and "$ref" in n:
            t = spec
            for p in n["$ref"].lstrip("#/").split("/"):
                t = t[p]
            n = t
        return n

    def find(s, key, depth=0):
        s = deref(s)
        if depth > 10 or not isinstance(s, dict):
            return None
        if key in (s.get("properties") or {}):
            return s["properties"][key]
        for k in ("allOf", "oneOf", "anyOf"):
            for sub in s.get(k, []) or []:
                r = find(sub, key, depth + 1)
                if r is not None:
                    return r
        return None

    def props(s):
        s = deref(s)
        out = {}
        for k in ("allOf", "oneOf", "anyOf"):
            for sub in s.get(k, []) or []:
                out.update(props(sub))
        for name, raw in (s.get("properties") or {}).items():
            p = deref(raw)
            out.setdefault(name, (p.get("type"), p.get("enum"), p.get("default"), (p.get("description") or "").replace("\n", " ")[:170]))
        return out

    def rules_item(op):
        rb = deref(op["requestBody"])
        sch = deref(rb["content"]["application/json"]["schema"])
        rules = find(sch, "rules")
        return deref(deref(rules)["items"])

    for route, method in (
        ("/zones/{zone_id}/rulesets/phases/{ruleset_phase}/entrypoint", "put"),
        ("/zones/{zone_id}/rulesets/{ruleset_id}/rules", "post"),
    ):
        op = spec["paths"][route][method]
        print("=" * 100)
        print(method.upper(), route, "--", op.get("summary"))
        items = rules_item(op)
        variants = items.get("oneOf") or items.get("anyOf") or [items]
        print("rule variants:", len(variants))
        for v in variants:
            v = deref(v)
            p = props(v)
            act = (p.get("action") or (None, None))[1]
            print("--- action:", act, "| required:", v.get("required"))
            for k in ("ratelimit", "action_parameters"):
                raw = find(v, k)
                if raw is None:
                    continue
                pp = props(raw)
                print(f"   {k}:")
                for kk, vv in pp.items():
                    print(f"      {kk}: type={vv[0]} enum={vv[1]} default={vv[2]} -- {vv[3]}")
                    for sub in ("edge_ttl", "browser_ttl", "cache"):
                        subraw = find(raw, sub)
                        if subraw is not None and kk in sub:
                            for kkk, vvv in props(subraw).items():
                                print(f"         {kk}.{kkk}: type={vvv[0]} enum={vvv[1]} default={vvv[2]} -- {vvv[3]}")
            for k in ("expression", "description", "enabled", "action"):
                if k in p:
                    print(f"   {k}: type={p[k][0]} default={p[k][2]} -- {p[k][3]}")


if __name__ == "__main__":
    main()
