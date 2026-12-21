#!/usr/bin/env python3
"""Local web UI for map diff + barcode replacement before a map curl.

Run:  python3 server.py [--port 8765]
Open: http://127.0.0.1:8765

Python 3 standard library only. Listens on 127.0.0.1 by default; use --host 0.0.0.0 on a shared VM.
Every call that changes a butler server (replace_barcodes) is written to
logs/actions.log.
"""
import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import map_diff

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(ROOT, "static")
LOG_DIR = os.path.join(ROOT, "logs")
HOST_RE = re.compile(r"^[A-Za-z0-9.\-]+(:\d{1,5})?$")
TIMEOUT = 120

# read-only butler endpoints searched for entities sitting on a barcode
ENTITY_SOURCES = {
    "charger": "/api/v2/chargerinfo",
    "pps": "/api/v2/ppsinfo",
    "elevator": "/api/v2/elevatorinfo",
}
ENTITY_KEY_RE = re.compile(r"location|barcode|point|position", re.I)


def butler_base(host):
    host = (host or "").strip()
    if not HOST_RE.match(host):
        raise ValueError("butler host must be an IP or hostname, optionally with :port")
    return f"http://{host}" if ":" in host else f"http://{host}:8181"


def http(method, url, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def log_action(entry):
    os.makedirs(LOG_DIR, exist_ok=True)
    entry["time_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    with open(os.path.join(LOG_DIR, "actions.log"), "a") as f:
        f.write(json.dumps(entry) + "\n")


def find_entities(obj, barcodes, source, path="", out=None):
    """Collect leaves whose key looks like a location and whose value is one of barcodes."""
    out = out if out is not None else []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(v, (dict, list)):
                find_entities(v, barcodes, source, f"{path}.{k}", out)
            elif ENTITY_KEY_RE.search(str(k)) and str(v) in barcodes:
                out.append({"barcode": str(v), "source": source, "field": f"{path}.{k}".lstrip("."),
                            "record": {kk: vv for kk, vv in obj.items() if not isinstance(vv, (dict, list))}})
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            find_entities(v, barcodes, source, f"{path}[{i}]", out)
    return out


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=STATIC, **kw)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def _json(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/version":
            return self._json(200, {"version": map_diff.VERSION})
        return super().do_GET()

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(length) or b"{}")
            route = self.path.split("?")[0]
            if route == "/api/diff":
                match = "barcode" if req.get("match") == "barcode" else "coordinate"
                ignore = [str(f) for f in req.get("ignore_fields", [])][:200]
                return self._json(200, map_diff.compare(req["current"], req["new"], match,
                                                        bool(req.get("include_runtime")), ignore))
            if route == "/api/fetch_map":
                base = butler_base(req.get("butler"))
                path = "/api/v2/gridinfo/multifloor" if req.get("multifloor", True) else "/api/map/all?details=true"
                status, text = http("GET", base + path)
                if status != 200:
                    return self._json(502, {"error": f"butler returned HTTP {status}", "body": text[:500]})
                return self._json(200, {"map": json.loads(text), "source": base + path})
            if route == "/api/entities":
                base = butler_base(req.get("butler"))
                barcodes = {str(b) for b in req.get("barcodes", [])}
                found, errors = [], {}
                for name, path in ENTITY_SOURCES.items():
                    status, text = http("GET", base + path)
                    if status != 200:
                        errors[name] = f"HTTP {status}"
                        continue
                    try:
                        find_entities(json.loads(text), barcodes, name, out=found)
                    except ValueError:
                        errors[name] = "response was not JSON"
                return self._json(200, {"matches": found, "errors": errors})
            if route == "/api/sanity":
                # read-only: GET check_sanity (runs bootup + always checks) and the check config list
                base = butler_base(req.get("butler"))
                t0 = datetime.datetime.now()
                status, text = http("GET", base + "/api/mhs/check_sanity")
                ms = int((datetime.datetime.now() - t0).total_seconds() * 1000)
                if status != 200:
                    return self._json(502, {"error": f"check_sanity returned HTTP {status}", "body": text[:500]})
                result = json.loads(text)
                cstatus, ctext = http("GET", base + "/api/mhs/sanity_checks/all")
                try:
                    config = json.loads(ctext) if cstatus == 200 else []
                except ValueError:
                    config = []
                return self._json(200, {"result": result, "config": config, "duration_ms": ms,
                                        "source": base + "/api/mhs/check_sanity",
                                        "config_error": None if cstatus == 200 else f"HTTP {cstatus}"})
            if route == "/api/replace":
                base = butler_base(req.get("butler"))
                pairs = [{"old": str(p["old"]), "new": str(p["new"])} for p in req.get("pairs", [])]
                if not pairs:
                    return self._json(400, {"error": "no pairs"})
                status, text = http("POST", base + "/api/replace_barcodes", pairs)
                log_action({"action": "replace_barcodes", "butler": base, "pairs": pairs,
                            "http_status": status, "response": text[:1000]})
                return self._json(200, {"http_status": status, "response": text})
            return self._json(404, {"error": "unknown route"})
        except (KeyError, ValueError) as e:
            return self._json(400, {"error": str(e)})
        except urllib.error.URLError as e:
            return self._json(502, {"error": f"cannot reach butler: {e.reason}"})
        except Exception as e:  # keep the UI informed instead of dropping the connection
            return self._json(500, {"error": f"{type(e).__name__}: {e}"})


def main():
    port, host = 8765, "127.0.0.1"
    if "--port" in sys.argv:
        port = int(sys.argv[sys.argv.index("--port") + 1])
    if "--host" in sys.argv:  # e.g. --host 0.0.0.0 to serve the team from a VM
        host = sys.argv[sys.argv.index("--host") + 1]
    srv = ThreadingHTTPServer((host, port), Handler)
    print(f"Map Diff Tool running at http://{host}:{port}  (Ctrl+C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
