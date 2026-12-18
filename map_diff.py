#!/usr/bin/env python3
"""Compare two butler map JSONs (current system map vs new map to be curled).

Same idea as the BS "MAP JSON DIFF FINDER" scripts, plus what is needed before a
map curl: barcode changes with their coordinates, what sits on each changed
barcode (grid_attribute / store_status / botid), and a safe replace order for
/api/replace_barcodes.

CLI:  python3 map_diff.py <current.json> <new.json> [--csv out.csv] [--include-runtime]
      current.json = map on the system now (FIRST file, "old"); new.json = map to curl.
      --csv writes the original script's CSV format, so the Confluence command
      `cat diff.csv | grep barcode | cut -d ',' -f6,7 ...` still works.
      --include-runtime also counts botid/store_status (as the original scripts do).
"""
import json
import os
import sys

# Never compared (same as the original mapjsonverifier scripts).
ALWAYS_IGNORED = {"coordinate", "world_coordinate", "floor_id", "floor"}
# Runtime state on a live system, not the layout. The original scripts count
# them as OTHERS; here they are skipped unless include_runtime=True.
RUNTIME_FIELDS = {"botid", "store_status"}

# field -> category key
FIELD_CATEGORY = {
    "barcode": "barcode",
    "grid_attribute": "grid_attribute",
    "size_info": "sizeinfo",
    "neighbours": "neighbours",
    "blocked": "blocked",
    "block_reasons": "blocked",
    "adjacency": "adjacency",
    "zone": "zone",
}

CATEGORIES = [
    ("barcode", "Barcode changes"),
    ("coord_missing", "Coordinates missing in new map"),
    ("coord_added", "Coordinates added in new map"),
    ("grid_attribute", "Grid attribute changes"),
    ("sizeinfo", "Size info changes"),
    ("neighbours", "Neighbour changes"),
    ("blocked", "Blocked changes"),
    ("adjacency", "Adjacency changes"),
    ("zone", "Zone changes"),
    ("others", "Other field changes"),
]


def _norm_coord(c):
    if isinstance(c, (list, tuple)):
        return "[" + ",".join(str(x) for x in c) + "]"
    return str(c).replace(" ", "")


def load_nodes(data):
    """Return {(floor, coordinate): node} from any of the known map JSON shapes:
    - with elevator (multifloor): [{"floor_id": 1, "map_values": [node, ...]}, ...]
    - without elevator:           [node, ...]  node has "coordinate" and "floor"
    - single floor (map/all):     [node, ...]  node has "coordinate", no floor (-> 1)
    - wrapped:    {"map": ...} / {"data": ...} / {"floors": ...}
    """
    if isinstance(data, (str, bytes)):
        data = json.loads(data)
    if isinstance(data, dict):
        if "map_values" in data:
            data = [data]
        else:
            for key in ("map", "data", "floors", "result", "maps"):
                if key in data:
                    return load_nodes(data[key])
            lists = [v for v in data.values() if isinstance(v, list)]
            if not lists:
                raise ValueError("unrecognised map JSON: no list of nodes/floors found")
            return load_nodes(lists[0])
    if not isinstance(data, list):
        raise ValueError("unrecognised map JSON shape")
    nodes = {}
    for item in data:
        if not isinstance(item, dict):
            continue
        if "map_values" in item:
            floor = item.get("floor_id", 1)
            for node in item["map_values"]:
                nodes[(floor, _norm_coord(node.get("coordinate")))] = node
        elif "coordinate" in item:
            floor = item.get("floor_id", item.get("floor", 1))
            nodes[(floor, _norm_coord(item["coordinate"]))] = item
    if not nodes:
        raise ValueError("no map nodes found (expected 'map_values' or nodes with 'coordinate')")
    return nodes


def _same(a, b):
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def _ctx(node):
    if not node:
        return {}
    return {k: node.get(k) for k in ("barcode", "grid_attribute", "store_status", "botid", "zone", "blocked")}


def diff_maps(current_data, new_data, include_runtime=False, ignore_fields=()):
    """current_data = map on the system now (first / "old"), new_data = map to curl."""
    cur = load_nodes(current_data)
    new = load_nodes(new_data)
    skip = ALWAYS_IGNORED | (set() if include_runtime else RUNTIME_FIELDS) | set(ignore_fields)
    rows = []

    def add(cat, key, field, old, newv, c_node, n_node):
        floor, coord = key
        rows.append({
            "category": cat, "floor": floor, "coordinate": coord, "field": field,
            "old": old, "new": newv,
            "current": _ctx(c_node), "new_node": _ctx(n_node),
        })

    for key in sorted(set(cur) | set(new), key=lambda k: (str(k[0]), k[1])):
        c, n = cur.get(key), new.get(key)
        if c is None:
            add("coord_added", key, "coordinate", None, n.get("barcode"), None, n)
            continue
        if n is None:
            add("coord_missing", key, "coordinate", c.get("barcode"), None, c, None)
            continue
        for field in sorted(set(c) | set(n)):
            if field in skip:
                continue
            if not _same(c.get(field), n.get(field)):
                add(FIELD_CATEGORY.get(field, "others"), key, field, c.get(field), n.get(field), c, n)

    barcode_changes = _plan_barcode_replacements(rows, cur, new)
    summary = {k: 0 for k, _ in CATEGORIES}
    for r in rows:
        summary[r["category"]] += 1

    # duplicate barcodes inside the new map (would break the curl)
    seen, dups = {}, []
    for key, node in new.items():
        b = node.get("barcode")
        if b in (None, "", "null"):
            continue
        if b in seen:
            dups.append({"barcode": b, "coordinates": [seen[b][1], key[1]], "floor": key[0]})
        else:
            seen[b] = key

    return {
        "categories": [{"key": k, "label": l, "count": summary[k]} for k, l in CATEGORIES],
        "total": len(rows),
        "rows": rows,
        "barcode_changes": barcode_changes,
        "duplicate_barcodes_in_new": dups,
        "meta": {
            "current_nodes": len(cur), "new_nodes": len(new),
            "floors_current": sorted({str(k[0]) for k in cur}),
            "floors_new": sorted({str(k[0]) for k in new}),
            "runtime_fields_ignored": [] if include_runtime else sorted(RUNTIME_FIELDS),
            "always_ignored": sorted(ALWAYS_IGNORED),
        },
    }


def _plan_barcode_replacements(rows, cur, new):
    """Barcode changes with a safe order for replace_barcodes.

    replace_barcodes fails with "Already exists" when the new barcode is still
    used somewhere in the current grid. If that barcode is itself being
    replaced, that replacement must run first. Cycles (A->B, B->A) need a
    temporary barcode.
    """
    pairs = []
    for r in rows:
        if r["category"] == "barcode":
            pairs.append({
                "floor": r["floor"], "coordinate": r["coordinate"],
                "old": r["old"], "new": r["new"],
                "grid_attribute": r["current"].get("grid_attribute"),
                "grid_attribute_new": r["new_node"].get("grid_attribute"),
                "store_status": r["current"].get("store_status"),
                "botid": r["current"].get("botid"),
                "zone": r["current"].get("zone"),
            })
    cur_by_barcode = {}
    for key, node in cur.items():
        cur_by_barcode.setdefault(str(node.get("barcode")), key)
    by_old = {str(p["old"]): p for p in pairs}

    for p in pairs:
        holder = cur_by_barcode.get(str(p["new"]))
        p["depends_on"] = None
        p["blocked_reason"] = None
        if holder and holder[1] != p["coordinate"]:
            if str(p["new"]) in by_old:
                p["depends_on"] = str(p["new"])  # replace that one first
            else:
                p["blocked_reason"] = (
                    f"new barcode {p['new']} already exists at {holder[1]} (floor {holder[0]}) "
                    "and is not being replaced")
        occupied = []
        if str(p.get("store_status")) not in ("0", "None", "null", ""):
            occupied.append(f"store_status={p['store_status']}")
        if str(p.get("botid")) not in ("null", "None", "", "undefined"):
            occupied.append(f"bot {p['botid']}")
        if p.get("grid_attribute") not in (None, "storable", "highway", "aisle", "vertical_aisle", "horizontal_aisle"):
            occupied.append(f"grid_attribute={p['grid_attribute']}")
        p["occupied"] = occupied

    # topological order: a pair runs after the pair it depends on
    order, state = [], {}

    def visit(p, stack):
        k = str(p["old"])
        if state.get(k) == 2:
            return
        if state.get(k) == 1:
            for q in stack[stack.index(k):]:
                by_old[q]["cycle"] = True
            return
        state[k] = 1
        stack.append(k)
        dep = p.get("depends_on")
        if dep and dep in by_old:
            visit(by_old[dep], stack)
        stack.pop()
        state[k] = 2
        order.append(p)

    for p in pairs:
        p.setdefault("cycle", False)
    for p in pairs:
        visit(p, [])
    for i, p in enumerate(order, 1):
        p["order"] = i
    return order


VERSION = "1.1.0"
_EMPTY = ("None", "", "null", "undefined")


def detect_format(data):
    if isinstance(data, (str, bytes)):
        data = json.loads(data)
    if isinstance(data, dict):
        return "wrapped object"
    if isinstance(data, list) and data and isinstance(data[0], dict):
        if "map_values" in data[0]:
            return "multifloor (with elevator)"
        if "floor" in data[0] or "floor_id" in data[0]:
            return "flat with floor (without elevator)"
        if "coordinate" in data[0]:
            return "flat single floor"
    return "unknown"


def _rid(key):
    return f"{key[0]}:{key[1]}"


def compare(current_data, new_data, match="coordinate", include_runtime=False, ignore_fields=()):
    """Record-level comparison for the UI.

    match="coordinate": records are grid cells (same as the original scripts).
    match="barcode":    records are barcodes; shows barcodes that moved between cells.
    The barcode replacement plan is always built per coordinate (that is how
    replace_barcodes works), whatever the match mode.
    """
    if isinstance(current_data, (str, bytes)):
        current_data = json.loads(current_data)
    if isinstance(new_data, (str, bytes)):
        new_data = json.loads(new_data)
    cur, new = load_nodes(current_data), load_nodes(new_data)
    skip = ALWAYS_IGNORED | (set() if include_runtime else RUNTIME_FIELDS) | set(ignore_fields)
    base = diff_maps(current_data, new_data, include_runtime, ignore_fields)

    records, nodes = [], {}
    if match == "barcode":
        def index(ns):
            idx, dups = {}, []
            for key, node in ns.items():
                b = str(node.get("barcode"))
                if b in _EMPTY:
                    continue
                if b in idx:
                    dups.append({"barcode": b, "coordinates": [idx[b][1], key[1]], "floor": key[0]})
                else:
                    idx[b] = key
            return idx, dups
        ci, cdups = index(cur)
        ni, ndups = index(new)
        common = 0
        for b in sorted(set(ci) | set(ni), key=lambda x: (len(x), x)):
            ck, nk = ci.get(b), ni.get(b)
            c, n = (cur[ck] if ck else None), (new[nk] if nk else None)
            fields = []
            if ck and nk:
                common += 1
                if ck != nk:
                    fields.append({"field": "coordinate", "category": "moved",
                                   "old": f"{ck[0]}:{ck[1]}", "new": f"{nk[0]}:{nk[1]}"})
                for f in sorted(set(c) | set(n)):
                    if f in skip or f == "barcode":
                        continue
                    if not _same(c.get(f), n.get(f)):
                        fields.append({"field": f, "category": FIELD_CATEGORY.get(f, "others"),
                                       "old": c.get(f), "new": n.get(f)})
                if not fields:
                    continue
                change = "modified"
            else:
                change = "added" if nk else "removed"
            rid = f"bc:{b}"
            key = nk or ck
            records.append({
                "id": rid, "floor": key[0], "coordinate_old": ck[1] if ck else None,
                "coordinate_new": nk[1] if nk else None, "barcode_old": b if ck else None,
                "barcode_new": b if nk else None, "change": change, "fields": fields,
                "current": _ctx(c), "new_node": _ctx(n),
            })
            nodes[rid] = {"current": c, "new": n}
        invalid = [dict(d, side="current") for d in cdups] + [dict(d, side="new") for d in ndups]
        unchanged = common - sum(1 for r in records if r["change"] == "modified")
        totals = (len(ci), len(ni))
    else:
        grouped = {}
        for r in base["rows"]:
            key = (r["floor"], r["coordinate"])
            g = grouped.setdefault(key, {"change": "modified", "fields": [], "current": r["current"], "new_node": r["new_node"]})
            if r["category"] == "coord_added":
                g["change"] = "added"
            elif r["category"] == "coord_missing":
                g["change"] = "removed"
            else:
                g["fields"].append({"field": r["field"], "category": r["category"], "old": r["old"], "new": r["new"]})
        for key, g in grouped.items():
            c, n = cur.get(key), new.get(key)
            rid = _rid(key)
            records.append({
                "id": rid, "floor": key[0], "coordinate_old": key[1] if c else None,
                "coordinate_new": key[1] if n else None,
                "barcode_old": c.get("barcode") if c else None, "barcode_new": n.get("barcode") if n else None,
                "change": g["change"], "fields": g["fields"], "current": g["current"], "new_node": g["new_node"],
            })
            nodes[rid] = {"current": c, "new": n}
        invalid = [dict(d, side="new") for d in base["duplicate_barcodes_in_new"]]
        common = len(set(cur) & set(new))
        unchanged = common - sum(1 for r in records if r["change"] == "modified")
        totals = (len(cur), len(new))

    counts = {"current_total": totals[0], "new_total": totals[1], "unchanged": unchanged, "invalid": len(invalid)}
    for ch in ("added", "removed", "modified"):
        counts[ch] = sum(1 for r in records if r["change"] == ch)
    field_counts = {}
    for r in records:
        for f in r["fields"]:
            field_counts[f["category"]] = field_counts.get(f["category"], 0) + 1
    return {
        "version": VERSION, "match": match, "include_runtime": include_runtime,
        "ignored_fields": sorted(skip),
        "format": {"current": detect_format(current_data), "new": detect_format(new_data)},
        "counts": counts, "field_counts": field_counts,
        "categories": base["categories"], "legacy_counts": legacy_counts(base), "total_field_changes": base["total"],
        "records": records, "nodes": nodes, "invalid": invalid,
        "barcode_changes": base["barcode_changes"],
        "duplicate_barcodes_in_new": base["duplicate_barcodes_in_new"],
        "meta": base["meta"],
    }


def legacy_counts(result):
    """Counts the way the original scripts print them (blocked = 'blocked' key only)."""
    c = {"BARCODE CHANGES": 0, "COORD MISSING": 0, "SIZEINFO CHANGES": 0, "NEIGHBOURS CHANGES": 0,
         "BLOCKED CHANGES": 0, "ADJACENCY CHANGES": 0, "OTHERS": 0}
    names = {"barcode": "BARCODE CHANGES", "coordinate": "COORD MISSING", "size_info": "SIZEINFO CHANGES",
             "neighbours": "NEIGHBOURS CHANGES", "blocked": "BLOCKED CHANGES", "adjacency": "ADJACENCY CHANGES"}
    for r in result["rows"]:
        c[names.get(r["field"], "OTHERS")] += 1
    return c


def write_legacy_csv(result, path, name1, name2):
    """Exactly the original CSV format: S.No,floor,"[x, y]",key,"old","new".
    The comma inside the coordinate is why `cut -d',' -f6,7` gives old,new."""
    with open(path, "w") as f:
        f.write(f"S.No,floor,coordinate,key,in {name1},in {name2}\n")
        for i, r in enumerate(result["rows"], 1):
            xy = r["coordinate"].strip("[]").split(",")
            coord = "[" + ", ".join(x.strip() for x in xy) + "]"
            if r["field"] == "coordinate":
                old, new = ("FOUND", "NOT FOUND") if r["category"] == "coord_missing" else ("NOT FOUND", "FOUND")
            else:
                old, new = r["old"], r["new"]
            f.write(f'{i},{r["floor"]},"{coord}",{r["field"]},"{old}","{new}"\n')


def _print_summary(result):
    print("=" * 73)
    for k, v in legacy_counts(result).items():
        print(f"{k:24}:  {v}")
    print(" " * 24 + "------------")
    print(f"{'TOTAL CHANGES':24}:  {result['total']}")
    print("=" * 73)
    print("By category: " + ", ".join(f"{c['label']} {c['count']}" for c in result["categories"] if c["count"]))
    if result["duplicate_barcodes_in_new"]:
        print(f"WARNING: {len(result['duplicate_barcodes_in_new'])} duplicate barcode(s) inside the new map")
    blocked = [p for p in result["barcode_changes"] if p["blocked_reason"] or p["cycle"]]
    if blocked:
        print(f"WARNING: {len(blocked)} barcode change(s) need attention before replace_barcodes")


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    with open(argv[1]) as f:
        cur = json.load(f)
    with open(argv[2]) as f:
        new = json.load(f)
    result = diff_maps(cur, new, include_runtime="--include-runtime" in argv)
    _print_summary(result)
    if "--csv" in argv:
        out = argv[argv.index("--csv") + 1]
        write_legacy_csv(result, out, os.path.basename(argv[1]), os.path.basename(argv[2]))
        print(f"CSV (original format) written: {os.path.abspath(out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
