# Map Diff Tool

A local web UI for the map curl process (BS Confluence: "Map Curl Process" and "MAP JSON DIFF FINDER").

You give it the **current map** (a file, or fetched straight from the butler server) and the **new map** to be curled. It shows every difference by category, with coordinates. It also lets you replace changed barcodes one by one through `/api/replace_barcodes` before the curl.

**Why barcode changes matter:** if a barcode changes in the new map and a PPS, charger, rack/MSU or bot sits on the old barcode, curling the map first loses it. Replace the barcodes first, then curl.

## Requirements

Python 3.8+ only, with no extra packages. It works on macOS, Linux and Windows.

## Run

```bash
cd map-diff-tool
python3 server.py            # or: python3 server.py --port 9000
```

Open http://127.0.0.1:8765. The server listens on your machine only.

### Hosting on a shared VM

```
python3 server.py --host 0.0.0.0 --port 8765
```

Then open `http://<VM_IP>:8765`. Anyone who can reach that port can call replace_barcodes on any butler the VM can reach, so keep the VM on the internal network (or firewall the port to your team). Every replace is logged to `logs/actions.log`.
To keep it running after logout: `nohup python3 server.py --host 0.0.0.0 > server.out 2>&1 &`.

## Using the UI (v1.1)

It uses a dark theme by default, with a toggle at the top right. The top bar shows the **target butler** that barcode replacements will change, and the tool version.

1. **Maps.**
   - **Current map** (system map, "old"): drag and drop, browse, or **Fetch** from a butler IP (multifloor or single floor). Fetch also downloads a backup copy.
   - **New map** (proposed, "new"): drag and drop or browse.
   - Each panel shows the file name, size, detected format and node count, or an error for malformed or unknown JSON. Use ✕ to clear a file.
2. **Comparison options.**
   - **Match records by coordinate** (grid cell, like the original scripts), **or by barcode**. Barcode mode shows barcodes that **moved** to another cell.
   - **Count runtime fields** (`botid` = bot on the cell, `store_status` = rack/MSU stored): off by default. Turn it on to match the original scripts.
   - **Fields compared:** chips for every field found in the maps. Click a chip to ignore that field.
3. **Summary.** Totals, added, removed, modified, unchanged and invalid/duplicate, with the comparison timestamp. Click a card to filter the explorer. The field chips (Barcode, Zone, Size info…) filter by field.
4. **Difference explorer.** Search, filter by change type, field and floor, sort, and page through 100 rows at a time.
   - Changed values show old (red, struck through) → new (green).
   - Select rows, then copy them or export CSV/JSON (selected rows, or all filtered rows).
   - It opens filtered to **barcode changes** in coordinate mode. Choose "All fields" to see everything.
   - **Inspect** opens a side panel: coordinates, barcode, every changed field, fields present on one side only, warnings (rack, bot, swap, removed), and the **current vs new node JSON with the changed fields highlighted**.
5. **Barcode replacements.** Set the **butler IP and setup name** where barcodes will be replaced. Rows come in safe order (after X / swap / blocked).
   - **Replace:** one pair per call.
   - **Replace all in order:** with a progress bar; you type the IP to confirm.
   - If checklist prerequisites (maintenance mode, bots stopped, Mnesia backup) aren't ticked, the confirmation warns you.
   - Every call is logged to `logs/actions.log`.
6. **Report & originals.** Download a change report (JSON/CSV, including replace results and the target butler), or the original map files. The tool never edits your files.
7. **Map curl checklist.** Progress bar and percentage, ticks saved in the browser, reset, and a **copy curl command** button that fills in the target IP. The curl itself stays manual.

The last comparison is kept for the browser session. After a reload, a **Restore** bar appears.

## CLI (no UI)

```bash
python3 map_diff.py current.json new.json --csv diff.csv [--include-runtime]
```

- **Order matters:** the **current system map comes first** (its values are "old"), and the new map comes second.
- `--csv` writes **exactly the original script's CSV format** (`S.No,floor,"[x, y]",key,"old","new"`), so the Confluence command still works:
  ```bash
  cat diff.csv | grep barcode | cut -d ',' -f6,7 | sed '1s;^;"old","new"\n;' | python3 -c 'import csv,json,sys; print(json.dumps([dict(r) for r in csv.DictReader(sys.stdin)]))'
  ```
- The printed summary uses the original labels: BARCODE CHANGES, COORD MISSING, SIZEINFO, NEIGHBOURS, BLOCKED, ADJACENCY, OTHERS.

## Relation to the original scripts

This tool replaces `mapjsonverifier.py` (with elevator), `mapjsonverifierwithoutfloor.py` (without elevator) and the single-floor variant.

**Map formats read:**
- with elevator: `[{floor_id, map_values: [...]}]`
- without elevator: flat nodes with `floor`
- single floor (`/api/map/all?details=true`): flat nodes, no floor

**Same rules as the originals:**
- Nodes are matched by (floor, coordinate).
- `world_coordinate` is never compared.
- A coordinate missing on either side counts as COORD MISSING. The UI shows "missing" and "added" separately.

**One difference:** the originals also count `botid` / `store_status`, which are runtime state. Here they are off by default. Use `--include-runtime`, or the checkbox in the UI, to get identical totals.

**Parity check:**
```bash
python3 tests/test_parity.py <any map.json>
```
It runs the original algorithm and this tool on the same modified copy and prints `PARITY OK` if every change matches.

## Categories

| Category | Meaning |
|---|---|
| Barcode changes | Same coordinate, different barcode. Replace before curling. |
| Coordinates missing in new map | Exists now, gone in the new map. Anything on it is lost. |
| Coordinates added in new map | New coordinate. |
| Grid attribute changes | e.g. storable → highway, pps, charger |
| Size info / Neighbours / Blocked / Adjacency / Zone | Changes in those fields |
| Other field changes | Any other field (e.g. world_coordinate, sector) |

`botid` and `store_status` are runtime state on a live system. They are shown as context but never counted as changes.

## Safety notes

- Do the map curl only in **maintenance mode**, with bots stopped. Back up Mnesia and the current map first.
- Replacements change the live system. After replacing, fetch the current map again and compare. Barcode changes should then be 0.
- Map shapes supported: multifloor (`[{floor_id, map_values: [...]}]`), flat node lists, and wrapped objects.

## Data sanity check (v1.2)

The "Data sanity check" section runs the butler's own sanity checks, read-only:

- `GET /api/mhs/check_sanity` runs every enabled check marked `bootup` or `always` and returns pass/fail per check.
  Failing **error** checks return the affected records (click the row to see them).
  **Warning** checks only return a count.
- `GET /api/mhs/sanity_checks/all` gives each check's type, schedule and module. Periodic-only and disabled checks are listed as "not run".

Typical use: run it before the map curl and click **Use this run as baseline**, then run it again after the curl and filter by
"Changed vs baseline". Baselines are saved per butler IP in the browser.

The tool never calls `POST /api/mhs/sanity` (writes reports and sends a notification) or `PUT /api/mhs/update/sanity_check` (changes the check config).
