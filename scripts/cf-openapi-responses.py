#!/usr/bin/env python3
"""Verify response field names for the Cloudflare endpoints FTD calls (Pages
deployments, zone list, DNS records, zone settings) against the official openapi.json.

Usage: python3 -I scripts/cf-openapi-responses.py <openapi.json>
"""
import json
import re
import sys


def main():
    spec = json.load(open(sys.argv[1], encoding="utf-8"))

    def deref(n):
        while isinstance(n, dict) and "$ref" in n:
            t = spec
            for p in n["$ref"].lstrip("#/").split("/"):
                t = t[p]
            n = t
        return n

    def props(op, where="resp"):
        rb = (
            op["responses"]["200"]["content"]["application/json"]["schema"]
            if where == "resp"
            else deref(op["requestBody"])["content"]["application/json"]["schema"]
        )
        out = {}

        def walk(x):
            x = deref(x)
            if not isinstance(x, dict):
                return
            for k in ("allOf", "oneOf", "anyOf"):
                for sub in x.get(k, []) or []:
                    walk(sub)
            for n, raw in (x.get("properties") or {}).items():
                p = deref(raw)
                desc = (p.get("description") or "")[:90]
                out.setdefault(n, (p.get("type"), desc))
                if n == "result" and p.get("type") == "array":
                    walk(p.get("items"))

        walk(rb)
        return out

    def q(route, method, keys=None, where="resp"):
        op = spec["paths"][route][method]
        p = props(op, where)
        print(f"== {method.upper()} {route}")
        for k, v in p.items():
            if keys is None or k in keys:
                print("   ", k, ":", v)

    def qparams(route, method):
        return [p.get("name") for p in spec["paths"][route][method]["parameters"] if p.get("in") == "query"]

    q(
        "/accounts/{account_id}/pages/projects/{project_name}/deployments",
        "get",
        keys={"id", "created_on", "environment", "env", "url", "stage", "result", "success", "errors", "result_info"},
    )
    print("   deployments query params:", qparams("/accounts/{account_id}/pages/projects/{project_name}/deployments", "get"))
    q("/zones", "get", keys={"id", "name", "status", "plan", "result", "success", "paused", "type", "development_mode"})
    print("   GET /zones query params:", qparams("/zones", "get"))
    print("   GET dns_records query params:", qparams("/zones/{zone_id}/dns_records", "get"))
    q("/zones/{zone_id}/dns_records", "get", keys={"id", "type", "name", "content", "proxied", "ttl", "zone_name", "result", "success"})
    op = spec["paths"]["/zones/{zone_id}/settings/{setting_id}"]["get"]
    txt = json.dumps(deref(op["responses"]["200"]["content"]["application/json"]["schema"]))
    print("   settings GET keys:", sorted(set(re.findall(r'"(value|modified_on|id|editable|on)"', txt))))
    # Pages build quota is a product limit (not in the spec); print the project object's build-related keys
    q("/accounts/{account_id}/pages/projects/{project_name}", "get", keys={"name", "subdomain", "domains", "production_branch", "result", "success"})


if __name__ == "__main__":
    main()
