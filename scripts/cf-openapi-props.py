#!/usr/bin/env python3
"""List every property (path, type, enum, short description) of a Cloudflare API
operation's request body, flattening allOf/oneOf. Exact field names come straight
from the official openapi.json.

Usage: python -I scripts/cf-openapi-props.py <openapi.json> <METHOD> <path-substring> [max-props]
"""
import json
import sys


def deref(spec, node):
    hops = 0
    while isinstance(node, dict) and "$ref" in node and hops < 20:
        target = spec
        for part in node["$ref"].lstrip("#/").split("/"):
            target = target[part]
        node = target
        hops += 1
    return node


def walk(spec, schema, prefix, out, seen_paths):
    schema = deref(spec, schema)
    if not isinstance(schema, dict):
        return
    for key in ("allOf", "oneOf", "anyOf"):
        for sub in schema.get(key, []) or []:
            walk(spec, sub, prefix, out, seen_paths)
    for name, raw in (schema.get("properties") or {}).items():
        prop = deref(spec, raw)
        path = f"{prefix}{name}"
        if path in seen_paths:
            continue
        seen_paths.add(path)
        typ = prop.get("type")
        if typ is None:
            typ = "/".join(str(x.get("type")) for x in (prop.get("oneOf") or prop.get("anyOf") or []))
        enum = prop.get("enum")
        default = prop.get("default")
        desc = (prop.get("description") or "").replace("\n", " ")[:220]
        line = f"{path}: {typ}"
        if enum:
            line += f" enum={enum}"
        if default is not None:
            line += f" default={json.dumps(default)}"
        if desc:
            line += f"  -- {desc}"
        out.append(line)
        for sub_key in ("items",):
            if sub_key in prop:
                walk(spec, prop[sub_key], path + "[]", out, seen_paths)
        walk(spec, prop, path + ".", out, seen_paths)
    if "items" in schema and isinstance(schema.get("items"), (dict, list)):
        walk(spec, schema["items"], prefix + "[]", out, seen_paths)


def main():
    spec_path, method, needle = sys.argv[1], sys.argv[2].lower(), sys.argv[3]
    limit = int(sys.argv[4]) if len(sys.argv) > 4 else 400
    with open(spec_path, encoding="utf-8") as fh:
        spec = json.load(fh)
    for route, methods in spec["paths"].items():
        if needle not in route or method not in methods:
            continue
        op = methods[method]
        print("=" * 100)
        print(f"{method.upper()} {route}  --  {op.get('summary')}")
        rb = op.get("requestBody", {}).get("content", {}).get("application/json", {}).get("schema")
        out, seen = [], set()
        if rb:
            rb = deref(spec, rb)
            print("required:", rb.get("required"))
            walk(spec, rb, "", out, seen)
            for line in out[:limit]:
                print("  " + line)
        else:
            print("  (no JSON request body)")
        params = [(p.get("name"), p.get("in")) for p in op.get("parameters", []) if p.get("in") != "header"]
        print("params:", params)


if __name__ == "__main__":
    main()
