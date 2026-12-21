// Map Diff Tool UI. Vanilla JS, no build step. Comparison logic lives in map_diff.py (server).
"use strict";
const $ = (id) => document.getElementById(id);
const IP_RE = /^[A-Za-z0-9.\-]+(:\d{1,5})?$/;
const PAGE = 100;
const RUNTIME = ["botid", "store_status"];
const ALWAYS_IGNORED = ["coordinate", "world_coordinate", "floor_id", "floor"];
const CAT_LABEL = { barcode: "Barcode", moved: "Moved (barcode → other cell)", grid_attribute: "Grid attribute", sizeinfo: "Size info",
  neighbours: "Neighbours", blocked: "Blocked", adjacency: "Adjacency", zone: "Zone", others: "Other fields" };

const S = {
  maps: { current: null, next: null }, names: { current: "", next: "" }, raw: { current: null, next: null },
  fields: [], ignored: new Set(), result: null, filtered: [], page: 0, selected: new Set(),
  cardFilter: null, replaced: {}, entities: {}, comparedAt: null,
};

// ---------------- utilities ----------------
function toast(msg, kind = "", ms = 3800) {
  const t = $("toast"); t.textContent = msg; t.className = `toast ${kind}`;
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), ms);
}
const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (v) => (v === null || v === undefined ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v));
const short = (v, n = 40) => { const s = fmt(v); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;
function download(name, text, type = "application/json") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function api(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T-]/g, "");

// ---------------- theme / version ----------------
document.documentElement.dataset.theme = store.get("theme", "dark");
$("themeBtn").onclick = () => {
  const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = t; store.set("theme", t);
};
fetch("/api/version").then((r) => r.json()).then((j) => ($("version").textContent = `v${j.version}`)).catch(() => {});

// ---------------- map structure (client-side validation) ----------------
function detect(data) {
  if (Array.isArray(data) && data.length && typeof data[0] === "object") {
    if ("map_values" in data[0]) return { ok: true, fmt: "Multifloor (with elevator)", nodes: data.reduce((n, f) => n + (f.map_values || []).length, 0) };
    if ("coordinate" in data[0]) return { ok: true, fmt: ("floor" in data[0] || "floor_id" in data[0]) ? "Flat with floor (without elevator)" : "Single floor", nodes: data.length };
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const k of ["map", "data", "floors", "result", "maps"]) if (k in data) return detect(data[k]);
  }
  return { ok: false, fmt: "Unrecognised structure: expected a list of floors with map_values, or a list of nodes with coordinate" };
}
function sampleFields(data) {
  const out = new Set();
  let nodes = [];
  if (Array.isArray(data) && data[0] && data[0].map_values) data.forEach((f) => (nodes = nodes.concat((f.map_values || []).slice(0, 200))));
  else if (Array.isArray(data)) nodes = data.slice(0, 400);
  nodes.forEach((n) => n && Object.keys(n).forEach((k) => out.add(k)));
  return [...out].filter((k) => !ALWAYS_IGNORED.includes(k) && !RUNTIME.includes(k)).sort();
}

// ---------------- inputs ----------------
function setMap(side, data, label, size) {
  const panel = side === "current" ? $("panelCur") : $("panelNew");
  const st = side === "current" ? $("curStatus") : $("newStatus");
  if (data === null) {
    S.maps[side] = null; S.raw[side] = null; panel.className = "panel"; st.className = "fstatus"; st.textContent = label || "No file loaded";
  } else {
    const d = detect(data);
    if (!d.ok) { S.maps[side] = null; panel.className = "panel err"; st.className = "fstatus err"; st.textContent = `${label}: ${d.fmt}`; }
    else {
      S.maps[side] = data; S.names[side] = label; panel.className = "panel ok"; st.className = "fstatus ok";
      st.textContent = `✓ ${label}${size ? " · " + mb(size) : ""} · ${d.fmt} · ${d.nodes} nodes`;
    }
  }
  const fields = new Set([...(S.maps.current ? sampleFields(S.maps.current) : []), ...(S.maps.next ? sampleFields(S.maps.next) : [])]);
  S.fields = [...fields].sort();
  renderFieldChips();
  $("compareBtn").disabled = !(S.maps.current && S.maps.next);
}
function readFile(file, side) {
  const st = side === "current" ? $("curStatus") : $("newStatus");
  st.className = "fstatus"; st.textContent = `Parsing ${file.name} (${mb(file.size)})…`;
  const rd = new FileReader();
  rd.onload = () => {
    try { const data = JSON.parse(rd.result); S.raw[side] = rd.result; setMap(side, data, file.name, file.size); }
    catch (e) { setMap(side, null); st.className = "fstatus err"; st.textContent = `${file.name}: malformed JSON (${e.message})`; }
  };
  rd.onerror = () => { st.className = "fstatus err"; st.textContent = "Could not read the file"; };
  rd.readAsText(file);
}
function wireDrop(dropId, inputId, side) {
  const d = $(dropId);
  $(inputId).onchange = (e) => { if (e.target.files[0]) readFile(e.target.files[0], side); e.target.value = ""; };
  d.ondragover = (e) => { e.preventDefault(); d.classList.add("over"); };
  d.ondragleave = () => d.classList.remove("over");
  d.ondrop = (e) => { e.preventDefault(); d.classList.remove("over"); if (e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0], side); };
}
wireDrop("dropCur", "curFile", "current");
wireDrop("dropNew", "newFile", "next");
$("clearCur").onclick = () => setMap("current", null);
$("clearNew").onclick = () => setMap("next", null);

$("fetchBtn").onclick = async () => {
  const ip = $("fetchIp").value.trim();
  if (!IP_RE.test(ip)) return toast("Enter a valid butler IP to fetch from", "err");
  $("curStatus").className = "fstatus"; $("curStatus").textContent = `Fetching from ${ip}…`;
  $("fetchBtn").disabled = true;
  try {
    const r = await api("/api/fetch_map", { butler: ip, multifloor: $("floorMode").value === "multi" });
    const text = JSON.stringify(r.map);
    S.raw.current = text;
    setMap("current", r.map, `fetched from ${ip}`, text.length);
    download(`current_map_${ip}_${stamp()}.json`, text);
    toast("Current map fetched; a backup copy was downloaded", "ok");
  } catch (e) {
    setMap("current", null); $("curStatus").className = "fstatus err"; $("curStatus").textContent = `Fetch failed: ${e.message}`;
  } finally { $("fetchBtn").disabled = false; }
};

function renderFieldChips() {
  if (!S.fields.length) { $("fieldChips").innerHTML = '<span class="muted small">Load a map to see its fields. Untick a field to ignore it.</span>'; return; }
  $("fieldChips").innerHTML = S.fields.map((f) => `<span class="chip ${S.ignored.has(f) ? "off" : "on"}" data-f="${esc(f)}" title="Click to ${S.ignored.has(f) ? "compare" : "ignore"}">${esc(f)}</span>`).join("");
  $("fieldChips").querySelectorAll(".chip").forEach((c) => (c.onclick = () => {
    const f = c.dataset.f; S.ignored.has(f) ? S.ignored.delete(f) : S.ignored.add(f); renderFieldChips();
  }));
}

// ---------------- compare ----------------
const matchMode = () => document.querySelector('input[name="match"]:checked').value;
$("compareBtn").onclick = async () => {
  $("spin").classList.remove("hidden"); $("compareBtn").disabled = true; $("cmpStatus").textContent = "Comparing…";
  try {
    const r = await api("/api/diff", { current: S.maps.current, new: S.maps.next, match: matchMode(),
      include_runtime: $("incRuntime").checked, ignore_fields: [...S.ignored] });
    S.comparedAt = new Date();
    loadResult(r, true);
    $("cmpStatus").textContent = "";
    $("summaryBox").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) { $("cmpStatus").textContent = ""; toast(`Comparison failed: ${e.message}`, "err", 6000); }
  finally { $("spin").classList.add("hidden"); $("compareBtn").disabled = !(S.maps.current && S.maps.next); }
};

function loadResult(r, save) {
  S.result = r; S.selected.clear(); S.page = 0; S.cardFilter = null; S.replaced = {}; S.entities = {};
  ["summaryBox", "explorerBox", "replaceBox", "reportBox"].forEach((id) => $(id).classList.remove("hidden"));
  $("replaceBox").classList.toggle("hidden", r.match !== "coordinate" && !r.barcode_changes.length);
  setupFilters(); renderSummary(); applyFilters(); renderReplace();
  if (save) {
    const payload = { at: S.comparedAt.toISOString(), names: S.names, result: r };
    try { sessionStorage.setItem("mapDiffLast", JSON.stringify(payload)); }
    catch (e) { try { sessionStorage.setItem("mapDiffLast", JSON.stringify({ ...payload, result: { ...r, nodes: {} } })); } catch (e2) {} }
  }
}

$("resetBtn").onclick = () => {
  if (S.result && !confirm("Reset the comparison and clear both maps?")) return;
  setMap("current", null); setMap("next", null); S.result = null; S.ignored.clear(); renderFieldChips();
  ["summaryBox", "explorerBox", "replaceBox", "reportBox"].forEach((id) => $(id).classList.add("hidden"));
  closeDrawer();
  try { sessionStorage.removeItem("mapDiffLast"); } catch (e) {}
};

// session restore
(function () {
  let last = null;
  try { last = JSON.parse(sessionStorage.getItem("mapDiffLast") || "null"); } catch (e) {}
  if (!last) return;
  $("restoreText").textContent = `Previous comparison from ${new Date(last.at).toLocaleString()} (${last.names.current || "current"} vs ${last.names.next || "new"}).`;
  $("restoreBar").classList.remove("hidden");
  $("restoreBtn").onclick = () => { S.comparedAt = new Date(last.at); S.names = last.names; loadResult(last.result, false); $("restoreBar").classList.add("hidden"); };
  $("restoreDismiss").onclick = () => $("restoreBar").classList.add("hidden");
})();

// ---------------- summary ----------------
function renderSummary() {
  const r = S.result, c = r.counts;
  $("stamp").textContent = `· ${S.comparedAt ? S.comparedAt.toLocaleString() : ""} · match by ${r.match} · ` +
    `${r.format.current} vs ${r.format.new} · runtime fields ${r.include_runtime ? "counted" : "not counted"}`;
  // Same categories and labels as the original mapjsonverifier output (coordinate-based)
  const lc = r.legacy_counts || {};
  const total = Object.values(lc).reduce((a, b) => a + b, 0);
  const cards = [
    ["CURRENT MAP", r.meta.current_nodes, ""], ["NEW MAP", r.meta.new_nodes, ""],
    ["BARCODE CHANGES", lc["BARCODE CHANGES"], "crit"], ["COORD MISSING", lc["COORD MISSING"], "crit"],
    ["SIZEINFO CHANGES", lc["SIZEINFO CHANGES"], "chg"], ["NEIGHBOURS CHANGES", lc["NEIGHBOURS CHANGES"], "chg"],
    ["BLOCKED CHANGES", lc["BLOCKED CHANGES"], "chg"], ["ADJACENCY CHANGES", lc["ADJACENCY CHANGES"], "chg"],
    ["OTHERS", lc["OTHERS"], "chg"], ["TOTAL CHANGES", total, "tot"],
  ];
  $("cards").innerHTML = cards.map(([l, n, kind]) => {
    const cls = kind === "crit" ? (n ? "rem" : "same") : kind === "chg" ? (n ? "mod" : "same") : "";
    const click = l === "BARCODE CHANGES" ? "click" : "";
    return `<div class="card ${cls} ${click}" ${click ? 'title="Show in the difference explorer"' : ""}><div class="n">${n ?? 0}</div><div class="l">${l}</div></div>`;
  }).join("");
  const bcCard = $("cards").querySelector(".card.click");
  if (bcCard) bcCard.onclick = () => $("explorerBox").scrollIntoView({ behavior: "smooth", block: "start" });
  $("catChips").innerHTML = "";
  const w = [];
  if (r.invalid.length) w.push(`<div class="alert bad">${r.invalid.length} duplicate barcode(s): ` +
    r.invalid.slice(0, 4).map((d) => `${esc(d.barcode)} at ${esc(d.coordinates.join(" & "))} (${d.side} map)`).join("; ") + ". Fix the map before curling.</div>");
  if (c.removed) w.push(`<div class="alert warn">${c.removed} record(s) exist now but not in the new map. Anything on them is lost after the curl.</div>`);
  const att = r.barcode_changes.filter((p) => p.blocked_reason || p.cycle).length;
  if (att) w.push(`<div class="alert warn">${att} barcode change(s) need a decision (swap or already-used barcode). See Barcode replacements.</div>`);
  $("warnings").innerHTML = w.join("");
}

// ---------------- explorer ----------------
// The explorer lists only barcode changes, as the original scripts' BARCODE CHANGES:
// same coordinate, different barcode. In "match by barcode" mode the equivalent is a barcode that moved cell.
const EXPLORER_CAT = () => (S.result && S.result.match === "barcode" ? "moved" : "barcode");
function setupFilters() {
  const r = S.result;
  $("explorerWhat").textContent = r.match === "barcode" ? "barcodes that moved to another cell" : "barcode changes (same coordinate, different barcode)";
  const floors = [...new Set(r.records.map((x) => String(x.floor)))].sort();
  $("fFloor").innerHTML = `<option value="all">All floors</option>` + floors.map((f) => `<option value="${esc(f)}">Floor ${esc(f)}</option>`).join("");
  $("q").value = "";
}
function coordKey(c) { const m = /\[(-?\d+),(-?\d+)\]/.exec(c || ""); return m ? [+m[1], +m[2]] : [1e9, 1e9]; }
function applyFilters() {
  const r = S.result, q = $("q").value.trim().toLowerCase();
  const fl = $("fFloor").value, cat = EXPLORER_CAT();
  let rows = r.records.filter((x) =>
    (fl === "all" || String(x.floor) === fl) && x.fields.some((f) => f.category === cat) &&
    (!q || `${x.coordinate_old} ${x.coordinate_new} ${x.barcode_old} ${x.barcode_new}`.toLowerCase().includes(q)));
  const sb = $("sortBy").value, order = { removed: 0, modified: 1, added: 2 };
  rows.sort((a, b) => {
    if (sb === "barcode") return String(a.barcode_old ?? a.barcode_new).localeCompare(String(b.barcode_old ?? b.barcode_new), undefined, { numeric: true });
    if (sb === "change") return order[a.change] - order[b.change];
    if (sb === "nfields") return b.fields.length - a.fields.length;
    const ka = coordKey(a.coordinate_old || a.coordinate_new), kb = coordKey(b.coordinate_old || b.coordinate_new);
    return (String(a.floor).localeCompare(String(b.floor))) || ka[0] - kb[0] || ka[1] - kb[1];
  });
  S.filtered = rows;
  S.page = Math.min(S.page, Math.max(0, Math.ceil(rows.length / PAGE) - 1));
  renderGrid();
}
["q"].forEach((id) => ($(id).oninput = () => { clearTimeout($(id)._h); $(id)._h = setTimeout(() => { S.page = 0; applyFilters(); }, 180); }));
["fFloor", "sortBy"].forEach((id) => ($(id).onchange = () => { S.page = 0; applyFilters(); }));

function fieldCell(x) {
  if (x.change !== "modified") return `<span class="muted">whole record ${x.change}</span>`;
  return x.fields.map((f) => {
    const scalar = typeof f.old !== "object" && typeof f.new !== "object";
    return `<span class="fchip ${f.category}" title="${esc(fmt(f.old))} → ${esc(fmt(f.new))}">${esc(f.field)}${scalar ? `: <span class="old">${esc(short(f.old, 18))}</span><span class="arrow">→</span><span class="new">${esc(short(f.new, 18))}</span>` : ""}</span>`;
  }).join("");
}
function onCell(x) {
  const c = x.current || {}, out = [];
  if (c.store_status !== undefined && ![0, "0", null].includes(c.store_status)) out.push(`<span class="badge warn">rack/MSU</span>`);
  if (c.botid && !["null", "undefined"].includes(String(c.botid))) out.push(`<span class="badge warn">bot ${esc(c.botid)}</span>`);
  return out.join("") || '<span class="muted">—</span>';
}
function renderGrid() {
  const rows = S.filtered, total = rows.length, start = S.page * PAGE, pageRows = rows.slice(start, start + PAGE);
  $("rowInfo").textContent = total ? `${start + 1}–${Math.min(start + PAGE, total)} of ${total}` : "";
  $("selInfo").textContent = `${S.selected.size} selected`;
  const empty = !total;
  $("grid").parentElement.classList.toggle("hidden", empty);
  $("gridEmpty").classList.toggle("hidden", !empty);
  if (empty) {
    const anyBc = S.result.records.some((x) => x.fields.some((f) => f.category === EXPLORER_CAT()));
    $("gridEmpty").textContent = !anyBc ? "NO BARCODE CHANGES identified" : "No barcode changes match the search / floor filter.";
  }
  // Same columns as the original script's CSV: S.No, floor, coordinate, key, in <file1>, in <file2>
  const isBc = S.result.match === "barcode", cat = EXPLORER_CAT();
  const n1 = S.names.current || "current map", n2 = S.names.next || "new map";
  $("grid").innerHTML = `<thead><tr><th><input type="checkbox" id="pageSel" title="Select page"></th>
    <th>S.No</th><th>Floor</th><th>${isBc ? "Barcode" : "Coordinate"}</th><th>Key</th>
    <th>in ${esc(n1)}</th><th>in ${esc(n2)}</th><th></th></tr></thead><tbody>` +
    pageRows.map((x, i) => {
      const sel = S.selected.has(x.id);
      const f = x.fields.find((y) => y.category === cat) || {};
      const ident = isBc ? esc(x.barcode_old ?? x.barcode_new) : esc(scriptCoord(x.coordinate_old ?? x.coordinate_new));
      return `<tr class="${sel ? "sel" : ""}" data-id="${esc(x.id)}">
        <td><input type="checkbox" class="rsel" ${sel ? "checked" : ""}></td>
        <td>${start + i + 1}</td><td>${esc(x.floor)}</td><td class="mono">${ident}</td><td class="mono">${esc(f.field)}</td>
        <td class="mono">${esc(fmt(f.old))}</td><td class="mono">${esc(fmt(f.new))}</td>
        <td><button class="small ghost insp">Inspect</button></td></tr>`;
    }).join("") + "</tbody>";
  $("grid").querySelectorAll("tr[data-id]").forEach((tr) => {
    const id = tr.dataset.id;
    tr.querySelector(".rsel").onchange = (e) => { e.target.checked ? S.selected.add(id) : S.selected.delete(id); tr.classList.toggle("sel", e.target.checked); $("selInfo").textContent = `${S.selected.size} selected`; };
    tr.querySelector(".insp").onclick = () => inspect(id);
  });
  const ps = $("pageSel");
  if (ps) ps.onchange = () => { pageRows.forEach((x) => (ps.checked ? S.selected.add(x.id) : S.selected.delete(x.id))); renderGrid(); };
  const pages = Math.ceil(total / PAGE);
  $("pager").innerHTML = pages > 1
    ? `<button class="small" id="pPrev" ${S.page === 0 ? "disabled" : ""}>‹ Prev</button><span class="muted small">Page ${S.page + 1} / ${pages}</span><button class="small" id="pNext" ${S.page >= pages - 1 ? "disabled" : ""}>Next ›</button>`
    : "";
  if (pages > 1) { $("pPrev").onclick = () => { S.page--; renderGrid(); }; $("pNext").onclick = () => { S.page++; renderGrid(); }; }
}
$("selAll").onclick = () => { S.filtered.forEach((x) => S.selected.add(x.id)); renderGrid(); };
$("selNone").onclick = () => { S.selected.clear(); renderGrid(); };
const selectedRecords = () => (S.selected.size ? S.result.records.filter((x) => S.selected.has(x.id)) : S.filtered);
function scriptCoord(c) { const m = /\[(-?\d+),\s*(-?\d+)\]/.exec(c || ""); return m ? `[${m[1]}, ${m[2]}]` : fmt(c); }
// Explorer export in the original script's CSV format (so `cut -d',' -f6,7` still gives old,new)
function explorerCsv(recs) {
  const cat = EXPLORER_CAT(), n1 = S.names.current || "current", n2 = S.names.next || "new";
  const lines = [`S.No,floor,coordinate,key,in ${n1},in ${n2}`];
  let i = 0;
  recs.forEach((x) => x.fields.filter((f) => f.category === cat).forEach((f) =>
    lines.push(`${++i},${x.floor},"${scriptCoord(x.coordinate_old ?? x.coordinate_new)}",${f.field},"${fmt(f.old)}","${fmt(f.new)}"`)));
  return lines.join("\n");
}
function recordsCsv(recs) {
  const q = (v) => `"${fmt(v).replace(/"/g, '""')}"`;
  const lines = ["id,floor,change,coordinate_old,coordinate_new,barcode_old,barcode_new,field,category,old,new"];
  recs.forEach((x) => {
    const base = [x.id, x.floor, x.change, x.coordinate_old, x.coordinate_new, x.barcode_old, x.barcode_new];
    if (!x.fields.length) lines.push([...base, "", "", "", ""].map(q).join(","));
    x.fields.forEach((f) => lines.push([...base, f.field, f.category, f.old, f.new].map(q).join(",")));
  });
  return lines.join("\n");
}
$("copySel").onclick = async () => {
  if (!S.selected.size) return toast("Select rows first", "err");
  try { await navigator.clipboard.writeText(JSON.stringify(selectedRecords(), null, 2)); toast(`Copied ${S.selected.size} record(s)`, "ok"); }
  catch (e) { toast("Clipboard blocked by the browser", "err"); }
};
$("csvOut").onclick = () => { const r = selectedRecords(); download(`barcode_changes_${stamp()}.csv`, explorerCsv(r), "text/csv"); toast(`Exported ${r.length} record(s)${S.selected.size ? " (selected)" : " (filtered)"}`, "ok"); };
$("jsonOut").onclick = () => { const r = selectedRecords(); download(`map_diff_${stamp()}.json`, JSON.stringify(r, null, 2)); toast(`Exported ${r.length} record(s)`, "ok"); };

// ---------------- inspector ----------------
function jsonHtml(obj, changed) {
  if (!obj) return '<span class="muted">Not present in this map</span>';
  const keys = Object.keys(obj).sort();
  const lit = (v) => {
    const s = JSON.stringify(v);
    if (typeof v === "string") return `<span class="s">${esc(s)}</span>`;
    if (typeof v === "number") return `<span class="num">${s}</span>`;
    if (v === null || typeof v === "boolean") return `<span class="lit">${s}</span>`;
    return esc(s);
  };
  return "{\n" + keys.map((k, i) => `<span class="ln ${changed.has(k) ? "chg" : ""}">  <span class="k">"${esc(k)}"</span>: ${lit(obj[k])}${i < keys.length - 1 ? "," : ""}</span>`).join("\n") + "\n}";
}
function inspect(id) {
  const r = S.result, x = r.records.find((y) => y.id === id); if (!x) return;
  const n = (r.nodes || {})[id] || {};
  const changed = new Set(x.fields.map((f) => f.field === "coordinate" ? "coordinate" : f.field));
  const cur = n.current, nw = n.new;
  const missing = cur && nw ? [...new Set([...Object.keys(cur), ...Object.keys(nw)])].filter((k) => !(k in cur) || !(k in nw)) : [];
  const warns = [];
  if (x.change === "removed") warns.push("Record is missing in the new map; anything on it is lost after the curl.");
  if (x.fields.some((f) => f.category === "barcode")) warns.push("Barcode changes here: replace it on the live system before curling.");
  const c = x.current || {};
  if (c.store_status && String(c.store_status) !== "0") warns.push(`store_status=${c.store_status}: a rack/MSU is stored on this cell now.`);
  if (c.botid && !["null", "undefined"].includes(String(c.botid))) warns.push(`Bot ${c.botid} is on this cell now.`);
  const plan = r.barcode_changes.find((p) => p.coordinate === (x.coordinate_old || x.coordinate_new) && String(p.floor) === String(x.floor));
  if (plan && plan.cycle) warns.push("Part of a barcode swap: needs a temporary barcode.");
  if (plan && plan.blocked_reason) warns.push(plan.blocked_reason);
  if (!r.nodes || !Object.keys(r.nodes).length) warns.push("Full node JSON is not available for a restored session; compare again to see it.");
  $("dTitle").textContent = `${x.change.toUpperCase()} · ${r.match === "barcode" ? "barcode " + (x.barcode_old ?? x.barcode_new) : x.coordinate_old ?? x.coordinate_new}`;
  $("dBody").innerHTML = `
    <div class="kv">
      <div>Record</div><div class="mono">${esc(x.id)}</div>
      <div>Floor</div><div>${esc(x.floor)}</div>
      <div>Coordinate</div><div class="mono">${esc(fmt(x.coordinate_old))} → ${esc(fmt(x.coordinate_new))}</div>
      <div>Barcode</div><div class="mono">${esc(fmt(x.barcode_old))} → ${esc(fmt(x.barcode_new))}</div>
      <div>Grid attribute</div><div>${esc(fmt(c.grid_attribute))} → ${esc(fmt((x.new_node || {}).grid_attribute))}</div>
      <div>World coordinate</div><div class="mono">${esc(fmt(cur && cur.world_coordinate))} → ${esc(fmt(nw && nw.world_coordinate))} <span class="muted small">(not compared)</span></div>
    </div>
    <div class="dsec">Changed attributes (${x.fields.length})</div>
    ${x.fields.length ? `<table><thead><tr><th>Field</th><th>Current</th><th>New</th></tr></thead><tbody>${x.fields.map((f) =>
      `<tr><td class="mono">${esc(f.field)}</td><td class="mono old" style="white-space:normal">${esc(fmt(f.old))}</td><td class="mono new" style="white-space:normal">${esc(fmt(f.new))}</td></tr>`).join("")}</tbody></table>`
      : `<div class="muted small">Whole record ${x.change}.</div>`}
    ${missing.length ? `<div class="dsec">Fields present on one side only</div><div class="mono small">${missing.map(esc).join(", ")}</div>` : ""}
    ${warns.length ? `<div class="dsec">Warnings</div>${warns.map((w) => `<div class="alert warn">${esc(w)}</div>`).join("")}` : ""}
    <div class="dsec">Node JSON (changed fields highlighted)</div>
    <div class="jsons"><div><div class="muted small">Current map</div><div class="json">${jsonHtml(cur, changed)}</div></div>
      <div><div class="muted small">New map</div><div class="json">${jsonHtml(nw, changed)}</div></div></div>`;
  $("drawer").classList.remove("hidden");
}
function closeDrawer() { $("drawer").classList.add("hidden"); }
$("dClose").onclick = closeDrawer;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });

// ---------------- barcode replacements ----------------
const pairs = () => (S.result ? S.result.barcode_changes : []);
const byOld = (old) => pairs().find((p) => String(p.old) === String(old));
const isDone = (p) => !!(p && S.replaced[p.old] && S.replaced[p.old].ok);
const statusOf = (p) => (isDone(p) ? "done" : p.blocked_reason || p.cycle ? "attention" : "ready");
function target() { const ip = $("targetIp").value.trim(); return IP_RE.test(ip) ? { ip, name: $("targetName").value.trim() } : null; }
function updateEnv() {
  const t = target(), e = $("envPill");
  e.classList.toggle("set", !!t);
  e.textContent = t ? `Target: ${t.name ? t.name + " · " : ""}${t.ip}` : "Target: not set";
  store.set("target", { ip: $("targetIp").value, name: $("targetName").value });
}
const savedT = store.get("target", null);
if (savedT) { $("targetIp").value = savedT.ip || ""; $("targetName").value = savedT.name || ""; }
$("targetIp").oninput = updateEnv; $("targetName").oninput = updateEnv; updateEnv();
function needTarget() { const t = target(); if (!t) { toast("Enter the butler IP of the setup where barcodes should be replaced", "err"); $("targetIp").focus(); } return t; }
function prereqWarning() {
  const done = store.get("mapCurlSteps", {});
  const missing = [0, 1, 3].filter((i) => !done[i]).map((i) => `• ${STEPS[i]}`);
  return missing.length ? `\n\nChecklist items not ticked yet:\n${missing.join("\n")}` : "";
}

function renderReplace() {
  const list = pairs();
  const ready = list.filter((p) => statusOf(p) === "ready").length, att = list.filter((p) => statusOf(p) === "attention").length, done = list.filter(isDone).length;
  $("bcCounts").textContent = list.length ? `· ${list.length} total · ${ready} ready · ${att} need a decision · ${done} replaced` : "";
  const empty = !list.length;
  $("bcEmpty").classList.toggle("hidden", !empty);
  $("bcTable").parentElement.classList.toggle("hidden", empty);
  document.querySelectorAll("#replaceBox .target, #replaceBox .toolbar").forEach((el) => el.classList.toggle("hidden", empty));
  $("replaceAll").disabled = !ready;
  const f = $("bcFilter").value;
  $("bcTable").innerHTML = `<thead><tr><th>#</th><th>Floor</th><th>Coordinate</th><th>Old → New</th><th>Grid attribute</th>
    <th>On this barcode</th><th>Status</th><th>Note / response</th><th></th></tr></thead><tbody>` +
    list.filter((p) => f === "all" || statusOf(p) === f).map((p) => {
      const occ = (p.occupied || []).map((o) => `<span class="badge warn">${esc(o)}</span>`).join("");
      const ent = (S.entities[String(p.old)] || []).map((m) => `<span class="badge warn">${esc(m.source)}</span>`).join("");
      const b = [];
      if (isDone(p)) b.push('<span class="badge ok">replaced</span>'); else if (S.replaced[p.old]) b.push('<span class="badge bad">failed</span>');
      if (p.cycle) b.push('<span class="badge bad">swap</span>');
      if (p.blocked_reason) b.push('<span class="badge bad">blocked</span>');
      if (p.depends_on && !isDone(p)) b.push(`<span class="badge warn">after ${esc(p.depends_on)}</span>`);
      if (!b.length) b.push('<span class="badge ok">ready</span>');
      const dep = p.depends_on && !isDone(byOld(p.depends_on));
      const dis = isDone(p) || p.blocked_reason || p.cycle || dep;
      const note = (S.replaced[p.old] && S.replaced[p.old].msg) || p.blocked_reason || (p.cycle ? "Swap: replace via a temporary barcode (A→tmp, B→A, tmp→B)" : "");
      return `<tr><td>${p.order}</td><td>${esc(p.floor)}</td><td class="mono">${esc(p.coordinate)}</td>
        <td><span class="mono old">${esc(p.old)}</span><span class="arrow">→</span><span class="mono new">${esc(p.new)}</span></td>
        <td>${esc(fmt(p.grid_attribute))}${p.grid_attribute_new !== p.grid_attribute ? " → " + esc(fmt(p.grid_attribute_new)) : ""}</td>
        <td>${occ}${ent}${occ || ent ? "" : '<span class="muted">—</span>'}</td><td>${b.join("")}</td>
        <td class="note">${esc(note)}</td>
        <td><button class="small" data-old="${esc(p.old)}" ${dis ? "disabled" : ""}>Replace</button></td></tr>`;
    }).join("") + "</tbody>";
  $("bcTable").querySelectorAll("button[data-old]").forEach((btn) => (btn.onclick = () => replaceOne(btn.dataset.old, true)));
}
$("bcFilter").onchange = renderReplace;

async function replaceOne(old, ask) {
  const p = byOld(old), t = needTarget(); if (!t || !p) return false;
  if (ask && !confirm(`Replace barcode ${p.old} → ${p.new} at ${p.coordinate}\non ${t.name ? t.name + " " : ""}butler ${t.ip}?\n\nThis changes the live system.${prereqWarning()}`)) return false;
  try {
    const r = await api("/api/replace", { butler: t.ip, pairs: [{ old: p.old, new: p.new }] });
    const ok = r.http_status >= 200 && r.http_status < 300;
    S.replaced[p.old] = { ok, msg: `HTTP ${r.http_status}: ${String(r.response).slice(0, 200)}` };
    toast(ok ? `Replaced ${p.old} → ${p.new}` : `Replace failed (HTTP ${r.http_status})`, ok ? "ok" : "err");
  } catch (e) { S.replaced[p.old] = { ok: false, msg: e.message }; toast(`Replace failed: ${e.message}`, "err"); }
  renderReplace();
  return S.replaced[p.old].ok;
}
$("replaceAll").onclick = async () => {
  const t = needTarget(); if (!t) return;
  const todo = pairs().filter((p) => statusOf(p) === "ready");
  const typed = prompt(`Replace ${todo.length} barcode(s) one by one, in order, on ${t.name ? t.name + " " : ""}butler ${t.ip}.\nStops at the first failure.${prereqWarning()}\n\nType the butler IP (${t.ip}) to confirm.`);
  if (typed !== t.ip) return toast("Cancelled");
  $("progress").classList.remove("hidden");
  for (let i = 0; i < todo.length; i++) {
    $("progressText").textContent = `${i}/${todo.length} · ${todo[i].old} → ${todo[i].new}`;
    $("bar").style.width = `${(i / todo.length) * 100}%`;
    if (!(await replaceOne(todo[i].old, false))) { $("progressText").textContent = `Stopped at ${todo[i].old} → ${todo[i].new}`; return; }
  }
  $("bar").style.width = "100%";
  $("progressText").textContent = `${todo.length}/${todo.length} done. Fetch the current map again and compare to confirm 0 barcode changes.`;
};
$("copyPayload").onclick = async () => {
  const payload = pairs().map((p) => ({ old: String(p.old), new: String(p.new) }));
  try { await navigator.clipboard.writeText(JSON.stringify(payload)); toast(`Copied ${payload.length} pair(s) in safe order`, "ok"); }
  catch (e) { toast("Clipboard blocked by the browser", "err"); }
};
$("entBtn").onclick = async () => {
  const ip = (target() || {}).ip || $("fetchIp").value.trim();
  if (!IP_RE.test(ip)) return toast("Enter a target or fetch butler IP first", "err");
  $("entBtn").disabled = true;
  try {
    const r = await api("/api/entities", { butler: ip, barcodes: pairs().map((p) => String(p.old)) });
    S.entities = {};
    r.matches.forEach((m) => (S.entities[m.barcode] = S.entities[m.barcode] || []).push(m));
    const errs = Object.entries(r.errors).map(([k, v]) => `${k}: ${v}`).join(", ");
    toast(`${r.matches.length} match(es) on ${ip}${errs ? ` (not checked: ${errs})` : ""}`, "ok", 6000);
    renderReplace();
  } catch (e) { toast(`Check failed: ${e.message}`, "err"); }
  finally { $("entBtn").disabled = false; }
};

// ---------------- report / originals ----------------
function report() {
  const r = S.result, t = target();
  return { generated_at: new Date().toISOString(), compared_at: S.comparedAt && S.comparedAt.toISOString(), tool_version: r.version,
    files: S.names, match: r.match, include_runtime: r.include_runtime, ignored_fields: r.ignored_fields, format: r.format,
    counts: r.counts, field_counts: r.field_counts, original_script_counts: r.legacy_counts,
    target_butler: t, barcode_changes: r.barcode_changes.map((p) => ({ ...p, replace_result: S.replaced[p.old] || null })),
    invalid: r.invalid, records: r.records };
}
$("reportJson").onclick = () => download(`map_diff_report_${stamp()}.json`, JSON.stringify(report(), null, 2));
$("reportCsv").onclick = () => download(`map_diff_report_${stamp()}.csv`, recordsCsv(S.result.records), "text/csv");
$("origCur").onclick = () => S.raw.current ? download(`original_${S.names.current || "current"}`.replace(/(\.json)?$/, ".json"), S.raw.current) : toast("Original current map is not in memory (reload it)", "err");
$("origNew").onclick = () => S.raw.next ? download(`original_${S.names.next || "new"}`.replace(/(\.json)?$/, ".json"), S.raw.next) : toast("Original new map is not in memory (reload it)", "err");

// ---------------- checklist ----------------
const STEPS = [
  "System in maintenance mode",
  "Bots disconnected / not moving",
  "Change butler + charger connection ports in sys.config",
  "Back up Mnesia and the current map JSON (Fetch saves a copy)",
  "Compare maps; review barcode changes and barcode/coordinate specific config",
  "Replace changed barcodes until 0 remain (compare again with a fresh current map)",
  "Restart butler_server",
  "Curl the map once 8181 is up; note the log timestamp",
  "Re-curl sector JSON after the map curl",
  "Revert the port changes and restart butler_server",
  "Disable maintenance mode; check initial_distance_cost (< 10k)",
  "Data sanity: baseline before the curl, re-run after it; no new errors",
];
function renderSteps() {
  const saved = store.get("mapCurlSteps", {});
  const n = STEPS.filter((_, i) => saved[i]).length, pct = Math.round((n / STEPS.length) * 100);
  $("checkPct").textContent = `${n}/${STEPS.length} · ${pct}%${n < STEPS.length ? " · pending" : " · complete"}`;
  $("checkBar").style.width = `${pct}%`;
  $("steps").innerHTML = STEPS.map((s, i) => `<li class="${saved[i] ? "done" : ""}"><label><input type="checkbox" data-i="${i}" ${saved[i] ? "checked" : ""}> ${esc(s)}</label></li>`).join("") +
    `<li style="list-style:none;margin-top:6px"><button class="small ghost" id="stepsReset">Reset checklist</button></li>`;
  $("steps").querySelectorAll("input").forEach((cb) => (cb.onchange = () => { saved[cb.dataset.i] = cb.checked; store.set("mapCurlSteps", saved); renderSteps(); }));
  $("stepsReset").onclick = () => { if (confirm("Untick all checklist items?")) { store.set("mapCurlSteps", {}); renderSteps(); } };
}
renderSteps();
$("copyCurl").onclick = async () => {
  const ip = (target() || {}).ip || "<BUTLER_IP>";
  const cmd = `curl -i -g -H"Content-type: application/json" -d@/home/gor/map.json -XPOST http://${ip.includes(":") ? ip : ip + ":8181"}/api/map/`;
  try { await navigator.clipboard.writeText(cmd); toast("Curl command copied (run it manually, in maintenance mode)", "ok"); } catch (e) { toast("Clipboard blocked", "err"); }
};

// ---------------- data sanity (read-only) ----------------
// Results: error check failing -> status false, details = records; warning check -> status true, details = [count].
const SN = { run: null };
const snKey = (ip) => `sanityBaseline:${ip}`;

function snRows(run) {
  const cfg = {}; (run.config || []).forEach((c) => (cfg[c.function_name] = c));
  return Object.entries(run.result.details || {}).map(([name, v]) => {
    const c = cfg[name] || {}, det = Array.isArray(v.details) ? v.details : [];
    let state = "pass", count = 0;
    if (v.status === false) { state = "error"; count = det.length; }
    else if (det.length) { state = "warning"; count = typeof det[0] === "number" ? det[0] : det.length; }
    return { name, state, count, details: det, type: c.type || "?", execution: c.execution || "?", module: c.module_name || "", id: c.sanity_id };
  });
}
function snCompare(rows, base) {
  if (!base) return {};
  const prev = {}; snRows(base).forEach((r) => (prev[r.name] = r));
  const out = {};
  rows.forEach((r) => {
    const p = prev[r.name];
    if (!p) out[r.name] = "new check";
    else if (p.state !== r.state) out[r.name] = `${p.state} → ${r.state}`;
    else if (p.count !== r.count) out[r.name] = `count ${p.count} → ${r.count}`;
  });
  return out;
}
async function snRun() {
  const ip = $("snIp").value.trim();
  const bad = !IP_RE.test(ip);
  $("snIp").classList.toggle("invalid", bad); $("snIpErr").classList.toggle("hidden", !bad);
  if (bad) { $("snIp").focus(); return; }
  if (!confirm(`Are you sure you want to run the data sanity check on butler ${ip}?`)) return toast("Sanity check cancelled");
  $("snRun").disabled = true; $("snSpin").classList.remove("hidden");
  try {
    const r = await api("/api/sanity", { butler: ip });
    SN.run = { ...r, ip, at: new Date().toISOString() };
    if (r.config_error) toast(`Check list not available (${r.config_error}); types shown as ?`, "err", 6000);
    renderSanity();
    const rows = snRows(SN.run), e = rows.filter((x) => x.state === "error").length;
    toast(e ? `Sanity: ${e} check(s) failing on ${ip}` : `Sanity passed on ${ip}`, e ? "err" : "ok", 6000);
  } catch (e) { toast(`Sanity check failed: ${e.message}`, "err", 7000); }
  finally { $("snRun").disabled = false; $("snSpin").classList.add("hidden"); }
}
function renderSanity() {
  const run = SN.run; if (!run) return;
  $("snOut").classList.remove("hidden");
  const rows = snRows(run), base = store.get(snKey(run.ip), null), diff = snCompare(rows, base);
  const n = (s) => rows.filter((r) => r.state === s).length, errs = n("error");
  $("snStamp").textContent = `· ${run.ip} · ${new Date(run.at).toLocaleString()} · ${(run.duration_ms / 1000).toFixed(1)} s`;
  const card = (v, l, cls) => `<div class="card ${cls}"><div class="n">${v}</div><div class="l">${l}</div></div>`;
  $("snCards").innerHTML = card(errs ? "FAIL" : "PASS", "Overall", errs ? "rem" : "ok") + card(rows.length, "Checks run", "") +
    card(errs, "Errors", errs ? "rem" : "same") + card(n("warning"), "Warnings", n("warning") ? "mod" : "same") + card(n("pass"), "Passed", "ok");
  $("snBase").innerHTML = base
    ? `Baseline: ${esc(new Date(base.at).toLocaleString())}. ${Object.keys(diff).length ? `<b>${Object.keys(diff).length} check(s) changed since then.</b>` : "No change since the baseline."}`
    : "No baseline for this butler yet. Use this run as the baseline before the curl.";
  const f = $("snFilter").value, q = $("snQ").value.trim().toLowerCase(), order = { error: 0, warning: 1, pass: 2 };
  const shown = rows.filter((r) => (f === "all" || (f === "problems" && r.state !== "pass") || (f === "changed" && diff[r.name])) &&
    (!q || r.name.toLowerCase().includes(q) || r.module.toLowerCase().includes(q)))
    .sort((a, b) => order[a.state] - order[b.state] || !!diff[b.name] - !!diff[a.name] || a.name.localeCompare(b.name));
  const badge = { error: "bad", warning: "warn", pass: "ok" };
  $("snTable").innerHTML = shown.length ? `<thead><tr><th>Status</th><th>Check</th><th>Type</th><th>Runs on</th><th>Module</th><th>Count</th><th>vs baseline</th></tr></thead><tbody>` +
    shown.map((r) => `<tr class="${r.state === "error" && r.details.length ? "click" : ""}" data-n="${esc(r.name)}">
      <td><span class="badge ${badge[r.state]}">${r.state.toUpperCase()}</span></td><td class="mono">${esc(r.name)}</td><td>${esc(r.type)}</td>
      <td>${esc(r.execution)}</td><td class="mono small">${esc(r.module)}</td><td class="mono">${r.state === "pass" ? "—" : r.count}</td>
      <td>${diff[r.name] ? `<span class="badge warn">${esc(diff[r.name])}</span>` : ""}</td></tr>`).join("") + "</tbody>" : "";
  $("snEmpty").classList.toggle("hidden", !!shown.length);
  $("snEmpty").textContent = f === "problems" ? "No errors or warnings." : f === "changed" ? "Nothing changed vs the baseline." : "No checks match.";
  $("snTable").querySelectorAll("tr.click").forEach((tr) => (tr.onclick = () => snInspect(tr.dataset.n)));
  const ran = new Set(rows.map((r) => r.name)), notRun = (run.config || []).filter((c) => !ran.has(c.function_name));
  const off = notRun.filter((c) => !c.apply), periodic = notRun.filter((c) => c.apply);
  $("snNotRun").textContent = notRun.length ? `Not run by this API: ${periodic.length} periodic-only check(s)` +
    `${off.length ? `, ${off.length} disabled (${off.map((c) => c.function_name).join(", ")})` : ""}.` : "";
}
function snInspect(name) {
  const r = snRows(SN.run).find((x) => x.name === name); if (!r) return;
  $("dTitle").textContent = `Sanity error · ${name}`;
  $("dBody").innerHTML = `<div class="kv"><div>Module</div><div class="mono">${esc(r.module)}</div><div>Type</div><div>${esc(r.type)}</div>
    <div>Runs on</div><div>${esc(r.execution)}</div><div>Sanity id</div><div>${esc(fmt(r.id))}</div><div>Records</div><div>${r.details.length}</div></div>
    <div class="dsec">Details returned by the butler</div><div class="json">${esc(JSON.stringify(r.details, null, 2))}</div>`;
  $("drawer").classList.remove("hidden");
}
$("snRun").onclick = snRun;
$("snIp").addEventListener("keydown", (e) => { if (e.key === "Enter") snRun(); });
$("snIp").addEventListener("input", () => { $("snIp").classList.remove("invalid"); $("snIpErr").classList.add("hidden"); });
$("snFilter").onchange = renderSanity;
$("snQ").oninput = renderSanity;
$("snSetBase").onclick = () => { if (!SN.run) return; store.set(snKey(SN.run.ip), SN.run); renderSanity(); toast(`Baseline saved for ${SN.run.ip}`, "ok"); };
$("snClearBase").onclick = () => { if (!SN.run) return; try { localStorage.removeItem(snKey(SN.run.ip)); } catch (e) {} renderSanity(); toast("Baseline cleared"); };
$("snJson").onclick = () => SN.run && download(`data_sanity_${SN.run.ip.replace(/[:.]/g, "_")}_${stamp()}.json`, JSON.stringify(SN.run, null, 2));
