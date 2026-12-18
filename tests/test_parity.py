#!/usr/bin/env python3
"""Check map_diff.py against the original mapjsonverifier logic (BS Confluence).

Usage: python3 tests/test_parity.py <map.json>
Builds a modified copy of the given map in memory, then compares per-coordinate
changes from the original algorithm with map_diff.diff_maps(include_runtime=True).
Works for the "with elevator" (floor_id + map_values) and flat ("floor") formats.
"""
import ast
import copy
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import map_diff  # noqa: E402


# ---- original logic (mapjsonverifier.py / mapjsonverifierwithoutfloor.py) ----
def dict_diff(first, second):
    diff = {}
    for key in set(first) - set(second):
        diff[key] = (first[key], "NOT FOUND")
    for key in set(second) - set(first):
        diff[key] = ("NOT FOUND", second[key])
    for key in set(first) & set(second):
        if first[key] != second[key]:
            diff[key] = (first[key], second[key])
    return diff or False


def getcoordsdict(data):
    out = {}
    if data and "map_values" in data[0]:
        items = [(v["floor_id"], i) for v in data for i in v["map_values"]]
    else:
        items = [(i.get("floor", 1), i) for i in data]
    for floor, i in items:
        tmp = {k: v for k, v in i.items() if k not in ["coordinate", "world_coordinate"]}
        x, y = ast.literal_eval(i["coordinate"])
        out[(floor, x, y)] = tmp
    return out


def original(j1, j2):
    a, b = getcoordsdict(j1), getcoordsdict(j2)
    res = set()
    for c in a:
        if c in b:
            for k in (dict_diff(a[c], b[c]) or {}):
                res.add((c, k))
        else:
            res.add((c, "coordinate"))
    for c in b:
        if c not in a:
            res.add((c, "coordinate"))
    return res


def mine(j1, j2):
    r = map_diff.diff_maps(j1, j2, include_runtime=True)
    out = set()
    for row in r["rows"]:
        x, y = ast.literal_eval(row["coordinate"])
        out.add(((row["floor"], x, y), row["field"]))
    return out, r


def mutate(data):
    new = copy.deepcopy(data)
    mv = new[0]["map_values"] if "map_values" in new[0] else new
    mv[0]["barcode"], mv[1]["barcode"] = mv[1]["barcode"], mv[0]["barcode"]
    mv[2]["barcode"] = "999999"
    mv[3]["size_info"] = [1, 2, 3, 4]
    mv[4]["blocked"] = not mv[4].get("blocked")
    mv[5]["zone"] = "Zone-X"
    mv[6]["store_status"] = 7
    mv[7]["world_coordinate"] = "[1,1]"  # must be ignored by both
    mv.pop(10)
    extra = dict(mv[20]); extra["coordinate"] = "[5000,5000]"; extra["barcode"] = "888888"
    mv.append(extra)
    return new


def main():
    data = json.load(open(sys.argv[1]))
    new = mutate(data)
    a = original(data, new)
    b, r = mine(data, new)
    print("original:", len(a), "changes | map_diff:", len(b), "changes")
    print("legacy counts:", map_diff.legacy_counts(r))
    if a == b:
        print("PARITY OK")
        return 0
    print("only in original:", sorted(a - b)[:10])
    print("only in map_diff:", sorted(b - a)[:10])
    return 1


if __name__ == "__main__":
    sys.exit(main())
