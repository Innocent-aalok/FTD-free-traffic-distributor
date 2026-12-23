#!/usr/bin/env python3
"""Print the exact request/response schemas for Cloudflare API paths (from the
official cloudflare/api-schemas openapi.json), resolving $ref references.

Usage: python -I scripts/cf-openapi-query.py <openapi.json> <path-substring> [<path-substring> ...]
"""
import json
import sys


def resolve(spec, node, depth=0, seen=None):
    seen = seen or set()
    if depth > 14:
        return "..."
    if isinstance(node, dict):
        if "$ref" in node:
            ref = node["$ref"]
            if ref in seen:
                return {"$circular": ref}
            target = spec
            for part in ref.lstrip("#/").split("/"):
                target = target[part]
            return resolve(spec, target, depth + 1, seen | {ref})
        return {k: resolve(spec, v, depth + 1, seen) for k, v in node.items()}
    if isinstance(node, list):
        return [resolve(spec, v, depth + 1, seen) for v in node]
    return node


def slim(schema):
    """Keep only the keys that matter for understanding a schema."""
    if isinstance(schema, dict):
        keep = {}
        for k in ("type", "required", "enum", "default", "description", "properties", "items", "oneOf", "anyOf", "allOf", "format", "minimum", "maximum", "minLength", "maxLength", "pattern", "title", "nullable"):
            if k in schema:
                keep[k] = slim(schema[k])
        # collapse description length
        if "description" in keep and isinstance(keep["description"], str) and len(keep["description"]) > 400:
            keep["description"] = keep["description"][:400] + "..."
        return keep
    if isinstance(schema, list):
        return [slim(s) for s in schema]
    return schema


def main():
    path = sys.argv[1]
    with open(path, encoding="utf-8") as fh:
        spec = json.load(fh)
    needles = sys.argv[2:]
    for route, methods in spec["paths"].items():
        if not any(n in route for n in needles):
            continue
        for method, op in methods.items():
            if method not in ("get", "post", "put", "patch", "delete"):
                continue
            print("=" * 100)
            print(f"{method.upper()} {route}")
            print(f"summary: {op.get('summary')}")
            if op.get("description"):
                print("description:", op["description"][:600].replace("\n", " "))
            params = [(p.get("name"), p.get("in"), p.get("required", False)) for p in op.get("parameters", []) if p.get("in") != "header"]
            print("params:", params)
            rb = op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema")
            if rb:
                if "--raw" in needles:
                    # --raw: fully resolved schema, no key filtering, for exact field names/enums
                    print("REQUEST BODY:", json.dumps(resolve(spec, rb), indent=1)[:24000])
                else:
                    print("REQUEST BODY:", json.dumps(slim(resolve(spec, rb)), indent=1)[:6000])
            for code, resp in op.get("responses", {}).items():
                sch = resp.get("content", {}).get("application/json", {}).get("schema")
                if sch:
                    print(f"RESPONSE {code}:", json.dumps(slim(resolve(spec, sch)), indent=1)[:2500])


if __name__ == "__main__":
    main()
