#!/usr/bin/env python3
"""
Uptime Dashboard -- offline variant, runs locally on the same PC as the game.
Building the actual telemetry/save data happens directly in the browser against
the local game API (127.0.0.1:9875) via game-client.js -- this server doesn't know
about the game itself, it just serves the dashboard files and holds persistent
state:

  - Layout editor positions (SQLite)
  - History: curated fleet KPIs + event log, pushed here by the browser once a
    minute via POST /metric_history instead of being polled from the game API

Each visitor gets a random UUID as a cookie on first visit and their own data
folder data/<uid>/dashboard_state.db -- irrelevant for the offline single-user
case, but harmless, and keeps the code identical to the remote backend.

The return channel into the game (/command, mod_commands_in.json) is deliberately
NOT included -- it's file-based and needs its own process running on the game PC.
Career stats (career.cfg) likewise not included, for the same reason as in the
remote deployment.

Start:  python server.py   (in the same folder as this file -- afterwards
        automatically opens the browser at http://localhost:8765/telemetry_dashboard.html)
"""
import http.server, json, os, re, sys, sqlite3, threading, time, uuid, webbrowser
import urllib.parse
from http.cookies import SimpleCookie
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, 'reconfigure'):
        _stream.reconfigure(encoding='utf-8', errors='replace')

SERVE_DIR = Path(__file__).parent
PORT = int(os.environ.get('DASHBOARD_PORT', 8765))

# ─────────────────────────────────────────────────────────
# Per-user data folder: data/<uid>/dashboard_state.db instead of a single global
# SQLite file. uid comes from a cookie (see Handler._get_uid).
# ─────────────────────────────────────────────────────────
UID_COOKIE = 'uptime_uid'
DATA_ROOT = SERVE_DIR / 'data'

def _valid_uid(u):
    try:
        uuid.UUID(str(u))
        return True
    except Exception:
        return False

def _db(uid):
    d = DATA_ROOT / uid
    d.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(d / 'dashboard_state.db'))
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('''CREATE TABLE IF NOT EXISTS layouts (
        tab_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at REAL NOT NULL)''')
    conn.execute('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    conn.execute('''CREATE TABLE IF NOT EXISTS metric_history (
        ts INTEGER NOT NULL, metric_key TEXT NOT NULL, value REAL NOT NULL,
        PRIMARY KEY (ts, metric_key))''')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_metric_history_key_ts ON metric_history(metric_key, ts)')
    conn.execute('''CREATE TABLE IF NOT EXISTS event_log (
        ts INTEGER NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL, message TEXT NOT NULL,
        PRIMARY KEY (ts, kind, message))''')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_event_log_ts ON event_log(ts)')
    return conn

def get_all_layouts(uid):
    conn = _db(uid)
    try:
        rows = conn.execute('SELECT tab_id, data FROM layouts').fetchall()
        tabs = {}
        for tab_id, data in rows:
            try:
                tabs[tab_id] = json.loads(data)
            except Exception:
                pass
        edit_mode = conn.execute('SELECT value FROM kv WHERE key=?', ('layout_edit_mode',)).fetchone()
        return {'tabs': tabs, 'edit_mode': bool(edit_mode and edit_mode[0] == '1')}
    finally:
        conn.close()

def set_layout(uid, tab_id, layout_obj):
    conn = _db(uid)
    try:
        if layout_obj is None:
            conn.execute('DELETE FROM layouts WHERE tab_id=?', (tab_id,))
        else:
            conn.execute('''INSERT INTO layouts (tab_id, data, updated_at) VALUES (?,?,?)
                ON CONFLICT(tab_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at''',
                (tab_id, json.dumps(layout_obj), time.time()))
        conn.commit()
    finally:
        conn.close()

def set_layout_edit_mode(uid, on):
    conn = _db(uid)
    try:
        conn.execute('''INSERT INTO kv (key, value) VALUES ('layout_edit_mode', ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value''', ('1' if on else '0',))
        conn.commit()
    finally:
        conn.close()

def get_kv(uid, key, default=None):
    conn = _db(uid)
    try:
        row = conn.execute('SELECT value FROM kv WHERE key=?', (key,)).fetchone()
        return row[0] if row else default
    finally:
        conn.close()

def set_kv(uid, key, value):
    conn = _db(uid)
    try:
        conn.execute('''INSERT INTO kv (key, value) VALUES (?,?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value''', (key, value))
        conn.commit()
    finally:
        conn.close()

MAX_VERLAUF_PANELS = 40
HISTORY_METRIC_KEYS = (
    'fleet:cash_dollars', 'fleet:reputation_pct', 'fleet:customer_count',
    'fleet:total_rps', 'fleet:power_draw_w', 'fleet:utilization_pct',
    'fleet:uplink_capacity_gbps', 'fleet:heat_load_w', 'fleet:active_ddos_gbps',
)

def get_verlauf_panels(uid):
    raw = get_kv(uid, 'verlauf_panels')
    if raw is None:
        return [{'id': k, 'metric': k} for k in HISTORY_METRIC_KEYS]
    try:
        panels = json.loads(raw)
        if not isinstance(panels, list):
            return []
        return [{'id': str(p.get('id')), 'metric': str(p.get('metric'))}
                for p in panels if isinstance(p, dict) and p.get('id') and p.get('metric')][:MAX_VERLAUF_PANELS]
    except Exception:
        return []

def set_verlauf_panels(uid, panels):
    if not isinstance(panels, list):
        return
    cleaned = [{'id': str(p.get('id')), 'metric': str(p.get('metric'))}
               for p in panels if isinstance(p, dict) and p.get('id') and p.get('metric')][:MAX_VERLAUF_PANELS]
    set_kv(uid, 'verlauf_panels', json.dumps(cleaned))

def reset_db(uid):
    conn = _db(uid)
    try:
        for tbl in ('layouts', 'kv', 'metric_history', 'event_log'):
            conn.execute(f'DELETE FROM {tbl}')
        conn.commit()
        conn.execute('VACUUM')
    finally:
        conn.close()

# ─────────────────────────────────────────────────────────
# History -- the client (game-client.js) pushes curated KPI values + new events
# here once a minute, instead of the server pulling them from the game API itself.
# ─────────────────────────────────────────────────────────
def store_metric_push(uid, ts, entries, events):
    conn = _db(uid)
    try:
        rows = [(ts, e.get('key'), e.get('value')) for e in entries
                if isinstance(e, dict) and e.get('key') in HISTORY_METRIC_KEYS
                and isinstance(e.get('value'), (int, float))]
        conn.executemany(
            'INSERT OR IGNORE INTO metric_history (ts, metric_key, value) VALUES (?,?,?)', rows)
        for e in (events or []):
            if not isinstance(e, dict):
                continue
            at_ns = e.get('at_ns')
            if at_ns is None:
                continue
            try:
                ev_ts = int(at_ns // 1_000_000_000)
            except Exception:
                continue
            conn.execute(
                'INSERT OR IGNORE INTO event_log (ts, kind, severity, message) VALUES (?,?,?,?)',
                (ev_ts, str(e.get('kind') or ''), str(e.get('severity') or 'Info'), str(e.get('message') or '')))
        conn.commit()
    finally:
        conn.close()

def _prune_history(uid):
    cutoff = int(time.time()) - 90 * 86400
    conn = _db(uid)
    try:
        conn.execute('DELETE FROM metric_history WHERE ts < ?', (cutoff,))
        conn.execute('DELETE FROM event_log WHERE ts < ?', (cutoff,))
        conn.commit()
    finally:
        conn.close()

def _prune_loop():
    while True:
        time.sleep(86400)
        if not DATA_ROOT.exists():
            continue
        for d in DATA_ROOT.iterdir():
            if not d.is_dir() or not _valid_uid(d.name):
                continue
            try:
                _prune_history(d.name)
            except Exception as e:
                print(f'[prune] Error ({d.name}): {e}', flush=True)

# ─────────────────────────────────────────────────────────
# Active-visitor tracking, kept for parity with the remote backend (not surfaced
# in the offline UI). "active" = sent a request within the last ACTIVE_WINDOW_S --
# pollSave() in app.js polls shop_catalog.json every 15s while the dashboard is
# open, which doubles here as a heartbeat.
# ─────────────────────────────────────────────────────────
ACTIVE_WINDOW_S = 60
_active_lock = threading.Lock()
_active = {}  # uid -> last seen timestamp

def _touch_active(uid):
    with _active_lock:
        is_new = uid not in _active
        _active[uid] = time.time()
    return is_new

def _active_count():
    now = time.time()
    with _active_lock:
        stale = [u for u, t in _active.items() if now - t > 3600]
        for u in stale:
            del _active[u]
        return sum(1 for t in _active.values() if now - t <= ACTIVE_WINDOW_S)

def _active_log_loop():
    while True:
        time.sleep(30)
        n = _active_count()
        print(f'[{time.strftime("%H:%M:%S")}] Active visitors (last {ACTIVE_WINDOW_S}s): {n}', flush=True)

_HISTORY_RANGE_SECONDS = {'1h': 3600, '24h': 86400, '7d': 604800, '30d': 2592000}

def get_history(uid, metric, range_key):
    range_s = _HISTORY_RANGE_SECONDS.get(range_key, 86400)
    cutoff = int(time.time()) - range_s
    bucket = max(60, range_s // 500)
    conn = _db(uid)
    try:
        series = []
        if metric in HISTORY_METRIC_KEYS:
            rows = conn.execute(
                'SELECT (ts / ?) * ? AS bts, AVG(value) FROM metric_history '
                'WHERE metric_key=? AND ts>=? GROUP BY bts ORDER BY bts',
                (bucket, bucket, metric, cutoff)).fetchall()
            series = [[r[0], round(r[1], 4)] for r in rows]
        ev_rows = conn.execute(
            'SELECT ts, kind, severity, message FROM event_log WHERE ts>=? ORDER BY ts',
            (cutoff,)).fetchall()
        events = [{'ts': r[0], 'kind': r[1], 'severity': r[2], 'message': r[3]} for r in ev_rows]
        return {'series': series, 'events': events}
    finally:
        conn.close()

# ─────────────────────────────────────────────────────────
# HTTP handler -- just persistence + static files, no game API access.
# ─────────────────────────────────────────────────────────
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(SERVE_DIR), **kw)

    # Reads the uid from the cookie; on first visit generates a new UUID, which
    # end_headers() then sends as a Set-Cookie. self._uid is computed once per
    # request and cached, since several places in the handler need it.
    def _get_uid(self):
        if getattr(self, '_uid', None):
            return self._uid
        uid = None
        raw = self.headers.get('Cookie', '')
        if raw:
            c = SimpleCookie()
            try:
                c.load(raw)
                if UID_COOKIE in c and _valid_uid(c[UID_COOKIE].value):
                    uid = c[UID_COOKIE].value
            except Exception:
                pass
        if not uid:
            uid = str(uuid.uuid4())
            self._new_uid = uid
        self._uid = uid
        is_new = _touch_active(uid)
        if is_new:
            print(f'[{time.strftime("%H:%M:%S")}] New visitor: {uid}', flush=True)
        return uid

    def do_GET(self):
        del self.headers['If-Modified-Since']
        del self.headers['If-None-Match']
        uid = self._get_uid()
        path = self.path.split('?')[0]
        if path == '/':
            self.send_response(302)
            self.send_header('Location', '/telemetry_dashboard.html')
            self.end_headers()
        elif path == '/shop_catalog.json':
            cat_path = SERVE_DIR / 'shop_catalog.json'
            if cat_path.exists():
                try:
                    self._json(json.loads(cat_path.read_text(encoding='utf-8')))
                except Exception as e:
                    self._json({'error': str(e)})
            else:
                self._json({})
        elif path == '/layouts.json':
            self._json(get_all_layouts(uid))
        elif path == '/history.json':
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            metric = (qs.get('metric') or [''])[0]
            range_key = (qs.get('range') or ['24h'])[0]
            self._json(get_history(uid, metric, range_key))
        elif path == '/verlauf_panels.json':
            self._json({'panels': get_verlauf_panels(uid)})
        elif path == '/telemetry_dashboard.html':
            self._serve_dashboard_html()
        else:
            super().do_GET()

    # Appends a ?v=<mtime> query to every locally referenced <script src=...>/
    # <link href=...>, kept for parity with the remote backend's cache-busting
    # (only relevant if this file is ever overwritten while the server is running).
    # No build step needed -- the mtime stamp changes automatically as soon as a
    # file gets overwritten.
    _ASSET_TAG_RE = re.compile(r'(src|href)="([a-zA-Z0-9_.-]+\.(?:js|css))"')

    def _serve_dashboard_html(self):
        html_path = SERVE_DIR / 'telemetry_dashboard.html'
        try:
            text = html_path.read_text(encoding='utf-8')
        except Exception as e:
            self.send_response(500)
            self.end_headers()
            self.wfile.write(str(e).encode())
            return

        def _tag(m):
            attr, fname = m.group(1), m.group(2)
            fpath = SERVE_DIR / fname
            ver = int(fpath.stat().st_mtime) if fpath.exists() else 0
            return f'{attr}="{fname}?v={ver}"'
        text = self._ASSET_TAG_RE.sub(_tag, text)

        body = text.encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        new_uid = getattr(self, '_new_uid', None)
        if new_uid:
            self.send_header('Set-Cookie',
                f'{UID_COOKIE}={new_uid}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly')
        super().end_headers()

    def do_POST(self):
        uid = self._get_uid()
        path = self.path.split('?')[0]
        try:
            length = int(self.headers.get('Content-Length', 0))
            raw = self.rfile.read(length) if length > 0 else b''
            body = json.loads(raw.decode('utf-8')) if raw else {}
        except Exception as e:
            self._json({'ok': False, 'error': f'Invalid request body: {e}'})
            return

        if path == '/layout':
            tab_id = str(body.get('tab', ''))
            if not tab_id:
                self._json({'ok': False, 'error': 'tab missing'})
                return
            layout = body.get('layout')
            set_layout(uid, tab_id, layout if isinstance(layout, dict) else None)
            self._json({'ok': True})
        elif path == '/layout_mode':
            set_layout_edit_mode(uid, bool(body.get('on', False)))
            self._json({'ok': True})
        elif path == '/db_reset':
            reset_db(uid)
            self._json({'ok': True})
        elif path == '/verlauf_panels':
            set_verlauf_panels(uid, body.get('panels'))
            self._json({'ok': True})
        elif path == '/metric_history':
            ts = body.get('ts')
            if not isinstance(ts, (int, float)):
                ts = int(time.time())
            store_metric_push(uid, int(ts), body.get('entries') or [], body.get('events') or [])
            self._json({'ok': True})
        else:
            self.send_response(404)
            self.end_headers()

    def _json(self, data):
        try:
            body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode('utf-8')
        except Exception as e:
            body = json.dumps({'error': str(e)}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass

if __name__ == '__main__':
    import socketserver
    os.chdir(SERVE_DIR)
    DATA_ROOT.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=_prune_loop, daemon=True).start()
    with socketserver.TCPServer(('', PORT), Handler) as srv:
        srv.allow_reuse_address = True
        url = f'http://localhost:{PORT}/telemetry_dashboard.html'
        print(f'Uptime Dashboard (offline): {url}')
        print('  Requirement: the game "Uptime" is running and its local API (127.0.0.1:9875) is reachable.')
        print('  Layouts/history are stored locally in data/.')
        print('Ctrl+C to stop.')
        threading.Timer(0.7, lambda: webbrowser.open(url)).start()
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            pass
