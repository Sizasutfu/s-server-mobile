"""
S-Server command-line entry point.

This module is invoked by:
  * the `s-server` console script (see [project.scripts] in pyproject.toml)
  * `python -m s_server`
  * `python -m s_server.cli` (for debugging)

All server logic lives here; `core/request.py` and `core/files.py` handle
HTTP parsing and safe path resolution respectively.
"""

import argparse
import hmac
import json
import secrets
import socket
import sys
import threading
import time

from html import escape
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, quote

from .core.request import Request
from .core.files import PathResolver, guess_content_type


MAX_REQUEST_BYTES = 65536
CLIENT_TIMEOUT = 5.0
CHUNK_SIZE = 65536
MAX_CONCURRENT = 20
DRAIN_TIMEOUT = 5.0

# Auth tuning
SESSION_TTL = 8 * 3600
MAX_LOGIN_ATTEMPTS = 5
LOGIN_WINDOW = 60

# Media detection
IMAGE_EXTS = {"png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"}
VIDEO_EXTS = {"mp4", "webm", "ogv", "mov", "m4v", "mkv", "avi"}

# Populated by main().
ROOT = None
RESOLVER = None
ACTIVE = None
PRINT_LOCK = None
ROOT_LOCK = threading.Lock()

# Auth state
AUTH_ENABLED = True
AUTH_CODE = None
SESSIONS = {}
SESSIONS_LOCK = threading.Lock()
LOGIN_ATTEMPTS = {}
LOGIN_ATTEMPTS_LOCK = threading.Lock()


def log(*parts):
    with PRINT_LOCK:
        print(*parts)


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------

def is_localhost(ip):
    return ip in ("127.0.0.1", "::1", "::ffff:127.0.0.1")


def generate_auth_code():
    return f"{secrets.randbelow(1_000_000):06d}"


def create_session():
    token = secrets.token_urlsafe(32)
    now = time.monotonic()
    with SESSIONS_LOCK:
        for k in [k for k, exp in SESSIONS.items() if exp < now]:
            del SESSIONS[k]
        SESSIONS[token] = now + SESSION_TTL
    return token


def check_session(token):
    if not token:
        return False
    now = time.monotonic()
    with SESSIONS_LOCK:
        exp = SESSIONS.get(token)
        if exp is None:
            return False
        if exp < now:
            del SESSIONS[token]
            return False
        return True


def destroy_session(token):
    if not token:
        return
    with SESSIONS_LOCK:
        SESSIONS.pop(token, None)


def login_rate_ok(ip):
    now = time.monotonic()
    with LOGIN_ATTEMPTS_LOCK:
        attempts = [t for t in LOGIN_ATTEMPTS.get(ip, []) if now - t < LOGIN_WINDOW]
        LOGIN_ATTEMPTS[ip] = attempts
        return len(attempts) < MAX_LOGIN_ATTEMPTS


def record_login_failure(ip):
    with LOGIN_ATTEMPTS_LOCK:
        LOGIN_ATTEMPTS.setdefault(ip, []).append(time.monotonic())


def clear_login_attempts(ip):
    with LOGIN_ATTEMPTS_LOCK:
        LOGIN_ATTEMPTS.pop(ip, None)


def parse_cookie(header_value):
    cookies = {}
    if not header_value:
        return cookies
    for part in header_value.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            cookies[k.strip()] = v.strip()
    return cookies


def safe_next(path):
    if not path or not path.startswith("/") or path.startswith("//"):
        return "/"
    if path.startswith("/__"):
        return "/"
    return path


def wants_json(request):
    """True if the client is asking for a JSON response (mobile app)."""
    accept = request.headers.get("accept", "").lower()
    return "application/json" in accept


# ---------------------------------------------------------------------------
# Root helpers
# ---------------------------------------------------------------------------

def fs_root_path():
    if sys.platform == "win32":
        anchor = Path.cwd().anchor
        return Path(anchor if anchor else "C:\\")
    return Path("/")


def detect_fs_root():
    return str(fs_root_path())


def is_filesystem_root(path):
    try:
        p = Path(path).resolve()
        return p == Path(p.anchor)
    except (OSError, ValueError):
        return False


def change_root(new_root):
    global ROOT, RESOLVER
    try:
        target = Path(new_root).resolve()
        if not target.is_dir():
            return False
        with ROOT_LOCK:
            ROOT = target
            RESOLVER = PathResolver(target)
        log("=" * 44)
        log(f"  ROOT CHANGED: {ROOT}")
        log("=" * 44)
        return True
    except (OSError, ValueError) as e:
        log(f"  ROOT change failed: {e}")
        return False


def list_windows_drives():
    if sys.platform != "win32":
        return []
    try:
        import ctypes
        bitmask = ctypes.windll.kernel32.GetLogicalDrives()
        drives = []
        for i in range(26):
            if bitmask & (1 << i):
                p = Path(f"{chr(65 + i)}:\\")
                try:
                    if p.exists():
                        drives.append(p)
                except OSError:
                    continue
        return drives
    except Exception:
        return []


def url_for_path(p):
    s = str(p)
    if sys.platform == "win32":
        s = s.replace("\\", "/")
    return quote(s, safe="/")


# ---------------------------------------------------------------------------
# HTTP primitives
# ---------------------------------------------------------------------------

def read_request(client):
    client.settimeout(CLIENT_TIMEOUT)
    data = b""
    while b"\r\n\r\n" not in data and len(data) < MAX_REQUEST_BYTES:
        try:
            chunk = client.recv(4096)
        except socket.timeout:
            break
        if not chunk:
            break
        data += chunk
    return data


def read_form_body(client, request, raw):
    try:
        length = int(request.headers.get("content-length", "0"))
    except (TypeError, ValueError):
        return b""
    if length <= 0 or length > 8192:
        return b""
    body = raw.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in raw else b""
    while len(body) < length:
        try:
            chunk = client.recv(length - len(body))
        except socket.timeout:
            break
        if not chunk:
            break
        body += chunk
    return body[:length]


def send_response(client, status, body, content_type="text/html; charset=utf-8",
                  head=False, extra_headers=None):
    if isinstance(body, str):
        body = body.encode("utf-8")
    header = (
        f"HTTP/1.1 {status}\r\n"
        f"Content-Type: {content_type}\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n"
    )
    if extra_headers:
        for k, v in extra_headers:
            header += f"{k}: {v}\r\n"
    header += "\r\n"
    client.sendall(header.encode("iso-8859-1") + (b"" if head else body))


def send_file(client, path, head=False):
    try:
        f = path.open("rb")
    except OSError:
        send_response(client, "403 Forbidden",
                      page("403 Forbidden", "Cannot read this file."))
        return
    with f:
        size = path.stat().st_size
        content_type = guess_content_type(path)
        header = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: {content_type}\r\n"
            f"Content-Length: {size}\r\n"
            "Connection: close\r\n"
            "\r\n"
        ).encode("iso-8859-1")
        client.sendall(header)
        if head:
            return
        while True:
            chunk = f.read(CHUNK_SIZE)
            if not chunk:
                break
            client.sendall(chunk)


def send_redirect(client, location, status="301 Moved Permanently",
                  set_cookie=None, extra_headers=None):
    header = (
        f"HTTP/1.1 {status}\r\n"
        f"Location: {location}\r\n"
    )
    if set_cookie:
        header += f"Set-Cookie: {set_cookie}\r\n"
    header += "Content-Length: 0\r\nConnection: close\r\n"
    if extra_headers:
        for k, v in extra_headers:
            header += f"{k}: {v}\r\n"
    header += "\r\n"
    client.sendall(header.encode("iso-8859-1"))


# ---------------------------------------------------------------------------
# Presentation
# ---------------------------------------------------------------------------

SIMPLE_CSS = """
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
       sans-serif; max-width: 700px; margin: 3em auto; padding: 0 1em;
       color: #222; background: #f8f9fa; text-align: center; }
h1 { font-size: 2em; color: #2c5f96; margin-bottom: 0.3em; }
p  { font-size: 1.05em; color: #555; }
code { background: #eef2f6; padding: 0.15em 0.4em; border-radius: 3px;
       font-size: 0.9em; color: #333; }
a { color: #2c5f96; text-decoration: none; font-weight: 500; }
a:hover { text-decoration: underline; }
.home { margin-top: 2em; display: inline-block; }
"""


def page(status_line, message, detail=""):
    return (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{escape(status_line)}</title>"
        f"<style>{SIMPLE_CSS}</style>"
        "</head><body>"
        f"<h1>{escape(status_line)}</h1>"
        f"<p>{escape(message)}</p>"
        f"{detail}"
        "</body></html>"
    )


def not_found(path):
    return page(
        "404 Not Found",
        "No such file or directory.",
        f"<p>Requested: <code>{escape(path)}</code></p>"
        "<p class='home'><a href='/'>← Back to root</a></p>",
    )


def format_size(n):
    if n is None:
        return ""
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024:
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} PB"


LOGIN_CSS = """
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
       sans-serif; background: #f8f9fa; color: #222;
       display: flex; align-items: center; justify-content: center;
       min-height: 100vh; margin: 0; padding: 1em; }
.login-box { background: #fff; padding: 2.5em 2em; border-radius: 12px;
             box-shadow: 0 4px 20px rgba(0,0,0,0.08); max-width: 380px;
             width: 100%; text-align: center; }
h1 { font-size: 1.5em; color: #2c5f96; margin: 0 0 0.3em; }
.subtitle { font-size: 0.92em; color: #666; margin: 0 0 1.8em; line-height: 1.5; }
input[type=text] { width: 100%; padding: 0.9em; font-size: 1.5em;
                   text-align: center; letter-spacing: 0.4em;
                   border: 1.5px solid #d0d7de; border-radius: 8px;
                   outline: none; font-family: 'SF Mono', Menlo, Consolas, monospace; }
input[type=text]:focus { border-color: #4a90d9;
                         box-shadow: 0 0 0 3px rgba(74,144,217,0.15); }
button { width: 100%; padding: 0.9em; font-size: 1em; font-weight: 600;
         color: #fff; background: #2c5f96; border: none; border-radius: 8px;
         margin-top: 1em; cursor: pointer; transition: background 0.15s; }
button:hover { background: #245180; }
.error { color: #c0392b; background: #fdecea; padding: 0.7em;
         border-radius: 6px; font-size: 0.9em; margin-bottom: 1.2em; }
@media (prefers-color-scheme: dark) {
    body { background: #16181c; color: #ddd; }
    .login-box { background: #252525; }
    h1 { color: #8ab4e8; }
    .subtitle { color: #aaa; }
    input[type=text] { background: #1a1a1a; color: #eee; border-color: #444; }
    .error { background: #3a1f1f; color: #ff8a80; }
}
"""


def send_login_page(client, address, error="", next_path="/", head=False):
    html = f"""<!DOCTYPE html>
<html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1'>
<title>Sign in — S-Server</title>
<style>{LOGIN_CSS}</style>
</head><body>
<div class='login-box'>
    <h1>S-Server</h1>
    <p class='subtitle'>Enter the 6-digit access code<br>shown in the server terminal.</p>
    {'<p class="error">' + escape(error) + '</p>' if error else ''}
    <form method='POST' action='/__login'>
        <input type='hidden' name='next' value='{escape(next_path)}'>
        <input type='text' name='code' inputmode='numeric' pattern='[0-9]{{6}}'
               maxlength='6' autofocus required placeholder='• • • • • •'
               autocomplete='off'>
        <button type='submit'>Sign in</button>
    </form>
</div>
</body></html>"""
    send_response(client, "200 OK", html, head=head,
                  extra_headers=[("Cache-Control", "no-store")])


LISTING_CSS = r"""
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
       sans-serif; max-width: 900px; margin: 2em auto; padding: 0 1em;
       color: #222; background: #f8f9fa; }
h1 { font-size: 1.4em; font-weight: 600; color: #2c5f96;
     border-bottom: 2px solid #4a90d9; padding-bottom: 0.4em;
     margin-bottom: 0.6em; }
.breadcrumb { font-size: 0.9em; color: #666; margin-bottom: 1em; }
.breadcrumb a { color: #2c5f96; text-decoration: none; }
.breadcrumb a:hover { text-decoration: underline; }
.crumb-sep { color: #aaa; margin: 0 0.3em; }
.crumb-current { color: #222; font-weight: 500; }
.toolbar { display: flex; align-items: center; gap: 0.8em;
           margin-bottom: 0.8em; flex-wrap: wrap; }
#search { flex: 1; min-width: 150px; padding: 0.55em 0.8em;
          border: 1px solid #d0d7de; border-radius: 6px; font-size: 0.95em;
          outline: none; background: #fff; }
#search:focus { border-color: #4a90d9;
                box-shadow: 0 0 0 3px rgba(74,144,217,0.15); }
.view-toggle { display: inline-flex; border: 1px solid #d0d7de;
               border-radius: 6px; overflow: hidden; flex-shrink: 0; }
.view-toggle button { background: #fff; border: none; padding: 0.55em 0.9em;
                      cursor: pointer; font-size: 0.9em; color: #666;
                      font-family: inherit; }
.view-toggle button.active { background: #2c5f96; color: #fff; }
.view-toggle button + button { border-left: 1px solid #d0d7de; }
.count { font-size: 0.85em; color: #888; white-space: nowrap; }
.nav { font-size: 0.9em; color: #666; margin-bottom: 1em; }
.nav a { color: #2c5f96; text-decoration: none; }
.nav a:hover { text-decoration: underline; }

table { width: 100%; border-collapse: collapse; background: #fff;
        box-shadow: 0 1px 4px rgba(0,0,0,0.08); border-radius: 6px;
        overflow: hidden; }
th { text-align: left; background: #eef2f6; color: #333;
     font-weight: 600; font-size: 0.85em; padding: 0.7em 1em;
     border-bottom: 1px solid #dde3ea; text-transform: uppercase;
     letter-spacing: 0.03em; }
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { background: #e3ebf3; }
.arrow { color: #4a90d9; font-size: 0.85em; margin-left: 0.2em; }
.th-size { text-align: right; }
.th-type { width: 8em; }
td { padding: 0.65em 1em; border-bottom: 1px solid #eee; }
tr:last-child td { border-bottom: none; }
tr:hover td { background: #f0f6ff; }
a { color: #2c5f96; text-decoration: none; }
a:hover { text-decoration: underline; }
td.name a { font-weight: 500; }
tr[data-dir='1'] .name a { font-weight: 600; }
.media-link { cursor: zoom-in; }
.size { text-align: right; color: #888; font-variant-numeric: tabular-nums;
        font-size: 0.9em; white-space: nowrap; }
.type { color: #888; font-size: 0.8em; }
.empty { text-align: center; color: #999; font-style: italic; padding: 2em 1em; }

#grid { display: none;
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
        gap: 12px; }
body.view-grid #grid { display: grid; }
body.view-grid #listing { display: none; }
.card { background: #fff; border-radius: 8px; overflow: hidden;
        box-shadow: 0 1px 3px rgba(0,0,0,0.1);
        transition: box-shadow 0.15s; }
.card:hover { box-shadow: 0 4px 12px rgba(0,0,0,0.15); }
.card-media { display: block; aspect-ratio: 1 / 1; background: #f0f3f6;
              overflow: hidden; position: relative; text-decoration: none; }
.card-media img, .card-media video { width: 100%; height: 100%;
                                      object-fit: cover; display: block; }
.card-media .icon { display: flex; align-items: center; justify-content: center;
                    height: 100%; font-size: 2.6em; color: #b8c2cc; }
.card-media .play-badge { position: absolute; inset: 0; display: flex;
                          align-items: center; justify-content: center;
                          background: rgba(0,0,0,0.3); color: #fff;
                          font-size: 1.8em; pointer-events: none; }
.card-name { padding: 0.5em 0.7em; font-size: 0.82em; white-space: nowrap;
             overflow: hidden; text-overflow: ellipsis; }
.card-name a { color: #333; text-decoration: none; }
.card-name a:hover { color: #2c5f96; text-decoration: underline; }
.card[data-kind='folder'] .card-name a { font-weight: 600; }

/* Fullscreen media viewer */
.modal { display: none; position: fixed; inset: 0; z-index: 1000;
         background: #000; }
.modal.open { display: block; }
.modal-content {
    position: absolute; inset: 0;
    display: flex; align-items: center; justify-content: center;
    background: #000;
}
.modal-content img {
    max-width: 100%; max-height: 100%;
    object-fit: contain; display: block;
    cursor: zoom-out;
}
.modal-content video {
    max-width: 100%; max-height: 100%;
    object-fit: contain; display: block;
    background: #000;
}
.modal-title {
    position: fixed;
    top: max(0.8em, env(safe-area-inset-top, 0px) + 0.4em);
    left: max(0.8em, env(safe-area-inset-left, 0px) + 0.4em);
    right: calc(max(0.8em, env(safe-area-inset-right, 0px) + 0.4em) + 3.6em);
    color: #fff; font-size: 0.85em; padding: 0.5em 0.8em;
    background: rgba(0,0,0,0.55); border-radius: 6px;
    -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
    word-break: break-all; pointer-events: none; z-index: 10;
    max-height: 3.6em; overflow: hidden;
    opacity: 0.85; transition: opacity 0.2s;
}
.modal:hover .modal-title { opacity: 1; }
.modal-close {
    position: fixed;
    top: max(0.8em, env(safe-area-inset-top, 0px) + 0.4em);
    right: max(0.8em, env(safe-area-inset-right, 0px) + 0.4em);
    width: 44px; height: 44px; border-radius: 50%;
    background: rgba(0,0,0,0.55); color: #fff;
    border: none; font-size: 1.4em; cursor: pointer;
    -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px);
    z-index: 10; display: flex; align-items: center; justify-content: center;
    padding: 0; line-height: 1; transition: background 0.15s;
}
.modal-close:hover { background: rgba(0,0,0,0.85); }

@media (prefers-color-scheme: dark) {
    body { background: #16181c; color: #ddd; }
    h1 { color: #8ab4e8; border-color: #4a90d9; }
    .breadcrumb { color: #aaa; }
    .breadcrumb a, .nav a { color: #8ab4e8; }
    .crumb-current { color: #ddd; }
    table { background: #252525; }
    th { background: #2a2a2a; color: #ccc; border-color: #333; }
    th.sortable:hover { background: #333; }
    td { border-color: #333; }
    tr:hover td { background: #2a2a2a; }
    a { color: #8ab4e8; }
    #search { background: #252525; color: #ddd; border-color: #444; }
    .count { color: #888; }
    .view-toggle { border-color: #444; }
    .view-toggle button { background: #252525; color: #ccc; }
    .view-toggle button.active { background: #2c5f96; color: #fff; }
    .view-toggle button + button { border-color: #444; }
    .card { background: #252525; }
    .card-media { background: #2f2f2f; }
    .card-name a { color: #ccc; }
}
"""


LISTING_JS = r"""
(function () {
    const table = document.getElementById('listing');
    const tbody = table.tBodies[0];
    const grid = document.getElementById('grid');
    const search = document.getElementById('search');
    const count = document.getElementById('count');
    const empty = document.getElementById('empty');

    function rows() { return Array.from(tbody.querySelectorAll('tr[data-name]')); }

    // ---------- View state ----------
    const VIEW_KEY = 's-server-view';
    const params = new URLSearchParams(location.search);
    let currentView = params.get('view');
    if (currentView !== 'grid' && currentView !== 'list') {
        currentView = localStorage.getItem(VIEW_KEY) || 'list';
    } else {
        localStorage.setItem(VIEW_KEY, currentView);
    }
    let gridBuilt = false;

    function applyView() {
        document.body.classList.toggle('view-grid', currentView === 'grid');
        document.querySelectorAll('.view-toggle button').forEach(b => {
            b.classList.toggle('active', b.dataset.view === currentView);
        });
        if (currentView === 'grid') buildGrid();
        applySearch();
    }

    document.querySelectorAll('.view-toggle button').forEach(b => {
        b.addEventListener('click', () => {
            currentView = b.dataset.view;
            localStorage.setItem(VIEW_KEY, currentView);
            applyView();
        });
    });

    // ---------- Lazy video loader ----------
    const videoObserver = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const v = entry.target;
            if (v.dataset.src) {
                v.src = v.dataset.src;
                delete v.dataset.src;
            }
            videoObserver.unobserve(v);
        }
    }, { rootMargin: '300px' });

    // ---------- Grid build (lazy) ----------
    function buildGrid() {
        if (gridBuilt) return;
        gridBuilt = true;
        for (const r of rows()) {
            const kind = r.dataset.kind;
            const name = r.dataset.name;
            const link = r.querySelector('a');
            const href = link.getAttribute('href');
            const display = link.textContent;
            const isMedia = (kind === 'image' || kind === 'video');

            const card = document.createElement('div');
            card.className = 'card';
            card.dataset.kind = kind;
            card.dataset.name = name;

            const mediaLink = document.createElement('a');
            mediaLink.href = href;
            mediaLink.className = 'card-media' + (isMedia ? ' media-link' : '');
            mediaLink.dataset.kind = kind;
            mediaLink.dataset.name = display;

            if (kind === 'image') {
                const img = document.createElement('img');
                img.loading = 'lazy';
                img.src = href;
                img.alt = '';
                mediaLink.appendChild(img);
            } else if (kind === 'video') {
                const v = document.createElement('video');
                v.preload = 'none';
                v.muted = true;
                v.playsInline = true;
                v.dataset.src = href + '#t=0.1';
                mediaLink.appendChild(v);
                const badge = document.createElement('span');
                badge.className = 'play-badge';
                badge.textContent = '▶';
                mediaLink.appendChild(badge);
                videoObserver.observe(v);
            } else {
                const icon = document.createElement('span');
                icon.className = 'icon';
                icon.textContent = kind === 'folder' ? '📁' : '📄';
                mediaLink.appendChild(icon);
            }
            card.appendChild(mediaLink);

            const nameDiv = document.createElement('div');
            nameDiv.className = 'card-name';
            const nameLink = document.createElement('a');
            nameLink.href = href;
            nameLink.textContent = display;
            nameDiv.appendChild(nameLink);
            card.appendChild(nameDiv);

            grid.appendChild(card);
        }
    }

    // ---------- Sort ----------
    let sortCol = 'name';
    let sortDir = 1;

    function applySort() {
        const rs = rows();
        rs.sort((a, b) => {
            const da = a.dataset.dir === '1';
            const db = b.dataset.dir === '1';
            if (da !== db) return da ? -1 : 1;
            let va, vb;
            if (sortCol === 'size') {
                va = parseInt(a.dataset.size, 10);
                vb = parseInt(b.dataset.size, 10);
            } else if (sortCol === 'type') {
                va = a.dataset.type; vb = b.dataset.type;
            } else {
                va = a.dataset.name; vb = b.dataset.name;
            }
            if (va < vb) return -1 * sortDir;
            if (va > vb) return  1 * sortDir;
            return 0;
        });
        for (const r of rs) tbody.appendChild(r);
        tbody.appendChild(empty);
        document.querySelectorAll('th[data-sort]').forEach(th => {
            th.querySelector('.arrow').textContent =
                th.dataset.sort === sortCol ? (sortDir === 1 ? '▲' : '▼') : '';
        });
        if (gridBuilt) {
            for (const r of rs) {
                const card = grid.querySelector(
                    `.card[data-name="${CSS.escape(r.dataset.name)}"]`);
                if (card) grid.appendChild(card);
            }
        }
    }

    document.querySelectorAll('th[data-sort]').forEach(th => {
        th.addEventListener('click', () => {
            const c = th.dataset.sort;
            if (c === sortCol) sortDir = -sortDir;
            else { sortCol = c; sortDir = 1; }
            applySort();
        });
    });

    // ---------- Search ----------
    function applySearch() {
        const q = search.value.trim().toLowerCase();
        let shown = 0;
        const rs = rows();
        for (const r of rs) {
            const m = !q || r.dataset.name.includes(q);
            r.style.display = m ? '' : 'none';
            if (m) shown++;
        }
        document.querySelectorAll('#grid .card').forEach(c => {
            const m = !q || c.dataset.name.includes(q);
            c.style.display = m ? '' : 'none';
        });
        count.textContent = q
            ? 'Showing ' + shown + ' of ' + rs.length
            : rs.length + ' item' + (rs.length === 1 ? '' : 's');
        if (rs.length === 0) {
            empty.textContent = 'Empty directory';
            empty.style.display = '';
        } else if (shown === 0) {
            empty.textContent = 'No matches';
            empty.style.display = '';
        } else {
            empty.style.display = 'none';
        }
    }
    search.addEventListener('input', applySearch);

    // ---------- Fullscreen modal ----------
    const modal = document.getElementById('modal');
    const modalContent = modal.querySelector('.modal-content');
    const modalTitle = modal.querySelector('.modal-title');

    function requestFullscreen(el) {
        const fn = el.requestFullscreen
                || el.webkitRequestFullscreen
                || el.mozRequestFullScreen
                || el.msRequestFullscreen;
        if (!fn) return;
        try {
            const p = fn.call(el);
            if (p && p.catch) p.catch(() => {});
        } catch (e) {}
    }

    function exitFullscreen() {
        if (!document.fullscreenElement
            && !document.webkitFullscreenElement
            && !document.mozFullScreenElement
            && !document.msFullscreenElement) return;
        const fn = document.exitFullscreen
                || document.webkitExitFullscreen
                || document.mozCancelFullScreen
                || document.msExitFullscreen;
        if (!fn) return;
        try {
            const p = fn.call(document);
            if (p && p.catch) p.catch(() => {});
        } catch (e) {}
    }

    function openModal(kind, href, name) {
        modalContent.replaceChildren();
        if (kind === 'video') {
            const v = document.createElement('video');
            v.src = href;
            v.controls = true;
            v.playsInline = true;
            v.autoplay = false;
            modalContent.appendChild(v);
        } else {
            const img = document.createElement('img');
            img.src = href;
            img.alt = '';
            modalContent.appendChild(img);
        }
        modalTitle.textContent = name;
        modal.classList.add('open');
        requestFullscreen(modal);
    }

    function closeModal() {
        modal.classList.remove('open');
        modalContent.replaceChildren();
        exitFullscreen();
    }

    modal.addEventListener('click', e => {
        if (e.target.tagName === 'VIDEO') return;
        closeModal();
    });

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') closeModal();
    });

    document.addEventListener('click', e => {
        const link = e.target.closest('a.media-link');
        if (!link) return;
        e.preventDefault();
        const kind = link.dataset.kind;
        const name = link.dataset.name || link.textContent.trim();
        const href = link.getAttribute('href');
        openModal(kind, href, name);
    });

    // ---------- Initial ----------
    applySort();
    applyView();
})();
"""


def render_directory_listing(path, url_path, has_index, is_local=False):
    try:
        children = sorted(
            path.iterdir(),
            key=lambda p: (not p.is_dir(), p.name.lower()),
        )
    except OSError:
        return page("500 Internal Server Error", "Cannot read this directory.")

    rows = []
    for child in children:
        try:
            is_dir = child.is_dir()
            size = None if is_dir else child.stat().st_size
        except OSError:
            continue

        name = child.name
        display = escape(name) + ("/" if is_dir else "")
        href = quote(name) + ("/" if is_dir else "")
        name_lower = name.lower()

        if is_dir:
            kind = "folder"
            type_label = "Folder"
            type_key = "0-folder"
            size_raw = 0
        else:
            ext = child.suffix.lower().lstrip(".")
            size_raw = size
            if ext in IMAGE_EXTS:
                kind = "image"
                type_label = ext.upper() if ext else "Image"
            elif ext in VIDEO_EXTS:
                kind = "video"
                type_label = ext.upper() if ext else "Video"
            else:
                kind = "file"
                type_label = ext.upper() if ext else "File"
            type_key = ext if ext else "zz-noext"

        link_extra = ""
        if kind in ("image", "video"):
            link_extra = (f" class='media-link' data-kind='{kind}' "
                          f"data-name='{escape(name)}'")

        rows.append(
            f"<tr data-name='{escape(name_lower)}' "
            f"data-size='{size_raw}' data-type='{escape(type_key)}' "
            f"data-kind='{kind}' data-dir='{'1' if is_dir else '0'}'>"
            f"<td class='name'><a href='{href}'{link_extra}>{display}</a></td>"
            f"<td class='size'>{'—' if is_dir else format_size(size)}</td>"
            f"<td class='type'>{escape(type_label)}</td>"
            f"</tr>"
        )

    rows_html = "\n".join(rows)
    empty_row = (
        "<tr id='empty' style='display:none'>"
        "<td colspan='3' class='empty'>No matches</td></tr>"
    )

    root_label = "Computer" if is_filesystem_root(ROOT) else "Home"
    parts = [p for p in url_path.split("/") if p]
    crumbs = [f"<a href='/'>{escape(root_label)}</a>"]
    acc = ""
    for i, part in enumerate(parts):
        acc += "/" + part
        label = escape(part)
        if i == len(parts) - 1:
            crumbs.append(f"<span class='crumb-current'>{label}</span>")
        else:
            crumbs.append(f"<a href='{quote(acc)}/'>{label}</a>")
    breadcrumb = " <span class='crumb-sep'>/</span> ".join(crumbs)

    nav = []
    if url_path != "/":
        nav.append("<a href='../'>↑ Parent</a>")
    if has_index:
        nav.append("<a href='./'>View index.html</a>")
    if is_local:
        nav.append("<a href='/__browse'>Change root</a>")
    if AUTH_ENABLED:
        nav.append("<a href='/__logout'>Sign out</a>")
    nav_html = " | ".join(nav)

    count = len(rows)
    count_text = f"{count} item{'s' if count != 1 else ''}"

    return f"""<!DOCTYPE html>
<html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1, viewport-fit=cover'>
<title>Index of {escape(url_path)}</title>
<style>{LISTING_CSS}</style>
</head><body>
<h1>Index of {escape(url_path)}</h1>
<div class='breadcrumb'>{breadcrumb}</div>
<div class='toolbar'>
    <input type='search' id='search' placeholder='Filter files…' autocomplete='off'>
    <div class='view-toggle'>
        <button type='button' data-view='list' title='List view'>📋 List</button>
        <button type='button' data-view='grid' title='Grid view'>🖼 Grid</button>
    </div>
    <span id='count' class='count'>{count_text}</span>
</div>
<div class='nav'>{nav_html}</div>
<table id='listing'>
<thead>
<tr>
    <th data-sort='name' class='sortable'>Name<span class='arrow'></span></th>
    <th data-sort='size' class='sortable th-size'>Size<span class='arrow'></span></th>
    <th data-sort='type' class='sortable th-type'>Type<span class='arrow'></span></th>
</tr>
</thead>
<tbody>
{rows_html}
{empty_row}
</tbody>
</table>
<div id='grid'></div>

<div id='modal' class='modal'>
    <button class='modal-close' aria-label='Close'>×</button>
    <div class='modal-title'></div>
    <div class='modal-content'></div>
</div>

<script>{LISTING_JS}</script>
</body></html>"""


# ---------------------------------------------------------------------------
# Login / logout handlers
# ---------------------------------------------------------------------------

def handle_login(client, address, raw, request):
    """
    Two response modes:

      HTML mode (browsers, no Accept: application/json):
        * 303 redirect with Set-Cookie on success
        * 200 login page with inline error on failure
        * 200 login page with rate-limit message

      JSON mode (Accept: application/json — used by the mobile app):
        * 200 {"ok": true, "token": "...", "next": "/"}
        * 401 {"ok": false, "error": "..."} on wrong code
        * 429 {"ok": false, "error": "..."} on rate limit

    The token is also in a Set-Cookie header in JSON mode so browsers
    that send Accept: application/json don't lose the cookie.
    """
    q = parse_qs(urlsplit(request.path).query)
    want_json = wants_json(request)

    if request.method == "GET":
        next_path = safe_next(q.get("next", ["/"])[0])
        send_login_page(client, address, next_path=next_path)
        return

    if request.method != "POST":
        send_response(client, "405 Method Not Allowed",
                      page("405 Method Not Allowed", "Use GET or POST."))
        return

    if not login_rate_ok(address[0]):
        log(f"  -> login rate limited ({address[0]})")
        if want_json:
            send_response(client, "429 Too Many Requests",
                          json.dumps({"ok": False,
                                      "error": "Too many attempts. Wait a minute."}),
                          content_type="application/json",
                          extra_headers=[("Cache-Control", "no-store")])
            return
        send_login_page(client, address,
                        error="Too many attempts. Please wait a minute.",
                        next_path="/")
        return

    body = read_form_body(client, request, raw)
    form = parse_qs(body.decode("utf-8", errors="replace"))
    next_path = safe_next(form.get("next", ["/"])[0])
    code = form.get("code", [""])[0].strip()

    valid = (len(code) == 6 and code.isdigit()
             and hmac.compare_digest(code.encode(), AUTH_CODE.encode()))

    if valid:
        clear_login_attempts(address[0])
        token = create_session()
        cookie = (f"s_auth={token}; HttpOnly; SameSite=Lax; "
                  f"Path=/; Max-Age={SESSION_TTL}")
        log(f"  -> login OK ({address[0]})")
        if want_json:
            payload = json.dumps({"ok": True, "token": token, "next": next_path})
            send_response(client, "200 OK", payload,
                          content_type="application/json",
                          extra_headers=[("Set-Cookie", cookie),
                                         ("Cache-Control", "no-store")])
            return
        send_redirect(client, next_path, status="303 See Other", set_cookie=cookie)
    else:
        record_login_failure(address[0])
        log(f"  -> login FAILED ({address[0]})")
        if want_json:
            send_response(client, "401 Unauthorized",
                          json.dumps({"ok": False,
                                      "error": "Incorrect code. Try again."}),
                          content_type="application/json",
                          extra_headers=[("Cache-Control", "no-store")])
            return
        send_login_page(client, address, error="Incorrect code. Try again.",
                        next_path=next_path)


def handle_logout(client, address, request):
    cookies = parse_cookie(request.headers.get("cookie", ""))
    token_from_cookie = cookies.get("s_auth")
    if not token_from_cookie:
        # Fallback: Bearer token in Authorization header
        auth_header = request.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            token_from_cookie = auth_header.split(" ", 1)[1].strip()
    destroy_session(token_from_cookie)
    log(f"  -> logout ({address[0]})")
    cookie = "s_auth=; Path=/; Max-Age=0"
    send_redirect(client, "/", status="303 See Other", set_cookie=cookie)


# ---------------------------------------------------------------------------
# File picker
# ---------------------------------------------------------------------------

def handle_browse(client, address, raw, request):
    if not is_localhost(address[0]):
        log("  -> browse denied (remote)")
        send_response(client, "403 Forbidden",
                      page("403 Forbidden",
                           "The file picker is only available from localhost."))
        return
    if request.method not in ("GET", "HEAD", "POST"):
        send_response(client, "405 Method Not Allowed",
                      page("405 Method Not Allowed", "Use GET, HEAD, or POST."))
        return
    is_head = (request.method == "HEAD")
    if request.method == "POST":
        body = read_form_body(client, request, raw)
        form = parse_qs(body.decode("utf-8", errors="replace"))
        action = form.get("action", [""])[0]
        if action == "select":
            path_str = form.get("path", [""])[0]
            if not path_str:
                send_redirect(client, "/__browse?error=Empty+path",
                              status="303 See Other")
                return
            try:
                target = Path(path_str).resolve()
            except (OSError, ValueError) as e:
                send_redirect(client, f"/__browse?error={quote(str(e))}",
                              status="303 See Other")
                return
            if not target.is_dir():
                send_redirect(client, "/__browse?error=Not+a+directory",
                              status="303 See Other")
                return
            if change_root(target):
                log(f"  -> root changed to {ROOT}")
                send_redirect(client,
                              f"/__browse?path={url_for_path(target)}&msg=changed",
                              status="303 See Other")
            else:
                send_redirect(client, "/__browse?error=Could+not+set+root",
                              status="303 See Other")
            return
        send_redirect(client, "/__browse", status="303 See Other")
        return
    q = parse_qs(urlsplit(request.path).query)
    path_param = q.get("path", [""])[0]
    msg = q.get("msg", [""])[0]
    error = q.get("error", [""])[0]
    if path_param and len(path_param) < 4096:
        try:
            browse_path = Path(path_param).resolve()
        except (OSError, ValueError):
            browse_path = fs_root_path()
    else:
        browse_path = fs_root_path()
    if not browse_path.is_dir():
        parent = browse_path.parent
        browse_path = parent if parent != browse_path else fs_root_path()
    html = render_browse_page(browse_path, msg=msg, error=error)
    send_response(client, "200 OK", html, head=is_head,
                  extra_headers=[("Cache-Control", "no-store")])


BROWSE_CSS = """
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
       sans-serif; max-width: 900px; margin: 2em auto; padding: 0 1em;
       color: #222; background: #f8f9fa; }
h1 { font-size: 1.4em; font-weight: 600; color: #2c5f96;
     border-bottom: 2px solid #4a90d9; padding-bottom: 0.4em;
     margin-bottom: 0.6em; }
.current { background: #eef2f6; padding: 0.7em 1em; border-radius: 6px;
           font-family: 'SF Mono', Menlo, Consolas, monospace;
           font-size: 0.9em; word-break: break-all; margin-bottom: 1em; }
.toolbar { display: flex; gap: 0.6em; margin-bottom: 1em; flex-wrap: wrap; }
.btn { display: inline-block; padding: 0.55em 1em; border-radius: 6px;
       font-size: 0.9em; text-decoration: none; border: 1px solid #d0d7de;
       background: #fff; color: #2c5f96; cursor: pointer; font-family: inherit; }
.btn:hover { background: #f0f6ff; }
.btn-primary { background: #2c5f96; color: #fff; border-color: #2c5f96; }
.btn-primary:hover { background: #245180; }
.btn-disabled { opacity: 0.5; cursor: not-allowed; }
form.inline { display: inline; margin: 0; }
form.pathform { display: flex; gap: 0.6em; margin-bottom: 1em; flex-wrap: wrap; }
.message { padding: 0.7em 1em; border-radius: 6px; margin-bottom: 1em;
           font-size: 0.9em; }
.message.ok { background: #d4edda; color: #155724; }
.message.err { background: #fdecea; color: #c0392b; }
.path-input { flex: 1; min-width: 200px; padding: 0.55em 0.8em;
              border: 1px solid #d0d7de; border-radius: 6px;
              font-family: 'SF Mono', Menlo, Consolas, monospace;
              font-size: 0.9em; background: #fff; }
.quick { margin-bottom: 1em; font-size: 0.9em; color: #666; }
.quick a { margin-right: 1em; color: #2c5f96; text-decoration: none; }
.quick a:hover { text-decoration: underline; }
table { width: 100%; border-collapse: collapse; background: #fff;
        box-shadow: 0 1px 4px rgba(0,0,0,0.08); border-radius: 6px;
        overflow: hidden; }
td { padding: 0.65em 1em; border-bottom: 1px solid #eee; }
tr:last-child td { border-bottom: none; }
tr:hover td { background: #f0f6ff; }
td a { color: #2c5f96; text-decoration: none; }
td a:hover { text-decoration: underline; }
.empty { text-align: center; color: #999; font-style: italic; padding: 2em 1em; }
.badge { color: #4a90d9; font-size: 0.85em; margin-left: 0.4em; }
@media (prefers-color-scheme: dark) {
    body { background: #16181c; color: #ddd; }
    h1 { color: #8ab4e8; }
    .current { background: #252525; }
    table { background: #252525; }
    td { border-color: #333; }
    tr:hover td { background: #2a2a2a; }
    .btn { background: #252525; color: #8ab4e8; border-color: #444; }
    .btn:hover { background: #333; }
    .btn-primary { background: #2c5f96; color: #fff; border-color: #2c5f96; }
    .message.ok { background: #1e3a24; color: #a3d9b0; }
    .message.err { background: #3a1f1f; color: #ff8a80; }
    .path-input { background: #252525; color: #ddd; border-color: #444; }
    .quick a { color: #8ab4e8; }
}
"""


def render_browse_page(browse_path, msg="", error=""):
    children = []
    list_error = None
    try:
        for child in browse_path.iterdir():
            try:
                if child.is_dir():
                    children.append(child)
            except OSError:
                continue
    except OSError as e:
        list_error = f"Cannot read this directory: {e}"
    children.sort(key=lambda p: p.name.lower())
    rows = []
    for child in children:
        try:
            rows.append(
                f"<tr><td>📁 <a href='?path={url_for_path(child)}'>"
                f"{escape(child.name)}</a></td></tr>"
            )
        except Exception:
            continue
    if list_error:
        rows_html = f"<tr><td class='empty'>{escape(list_error)}</td></tr>"
    elif not rows:
        rows_html = "<tr><td class='empty'>No subdirectories</td></tr>"
    else:
        rows_html = "\n".join(rows)
    parent = browse_path.parent
    if parent == browse_path:
        parent_link = "<span class='btn btn-disabled'>↑ Up</span>"
    else:
        parent_link = f"<a class='btn' href='?path={url_for_path(parent)}'>↑ Up</a>"
    quick = []
    fs_root = fs_root_path()
    if fs_root.resolve() != browse_path:
        quick.append(f"<a href='?path={url_for_path(fs_root)}'>Filesystem root</a>")
    home = Path.home()
    try:
        if home.exists() and home.resolve() != browse_path:
            quick.append(f"<a href='?path={url_for_path(home)}'>Home</a>")
    except OSError:
        pass
    if ROOT and ROOT != browse_path:
        quick.append(f"<a href='?path={url_for_path(ROOT)}'>Current root</a>")
    for drive in list_windows_drives():
        if drive.resolve() != browse_path:
            quick.append(
                f"<a href='?path={url_for_path(drive)}'>{escape(str(drive))}</a>"
            )
    quick_html = " ".join(quick) or "&nbsp;"
    msg_html = ""
    if msg == "changed":
        msg_html += ("<div class='message ok'>"
                     "Root changed successfully. New requests serve from this folder."
                     "</div>")
    if error:
        msg_html += f"<div class='message err'>{escape(error)}</div>"
    is_current_root = ROOT and browse_path == ROOT
    badge = "<span class='badge'>(current root)</span>" if is_current_root else ""
    return f"""<!DOCTYPE html>
<html><head><meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1'>
<title>Pick a folder — S-Server</title>
<style>{BROWSE_CSS}</style>
</head><body>
<h1>Pick a folder to serve</h1>
{msg_html}
<div class='current'>📂 {escape(str(browse_path))}{badge}</div>
<div class='toolbar'>
    {parent_link}
    <form method='POST' action='/__browse' class='inline'>
        <input type='hidden' name='action' value='select'>
        <input type='hidden' name='path' value='{escape(str(browse_path))}'>
        <button type='submit' class='btn btn-primary'>Use this folder as root</button>
    </form>
    <a class='btn' href='/'>Cancel</a>
</div>
<form method='GET' action='/__browse' class='pathform'>
    <input type='text' name='path' class='path-input'
           value='{escape(str(browse_path))}'
           placeholder='Type or paste a folder path'>
    <button type='submit' class='btn'>Go</button>
</form>
<div class='quick'>{quick_html}</div>
<table>
{rows_html}
</table>
</body></html>"""


# ---------------------------------------------------------------------------
# Request handling
# ---------------------------------------------------------------------------

def handle_directory(client, path, request, head, is_local):
    url_path = urlsplit(request.path).path
    query = parse_qs(urlsplit(request.path).query)
    if not url_path.endswith("/"):
        target = url_path + "/"
        if urlsplit(request.path).query:
            target += "?" + urlsplit(request.path).query
        log(f"  -> 301 redirect to {target}")
        send_redirect(client, target)
        return
    force_browse = query.get("browse", ["0"])[0] == "1"
    index = path / "index.html"
    if index.is_file() and not force_browse:
        log("  -> index.html")
        send_file(client, index, head=head)
        return
    log("  -> directory listing")
    html = render_directory_listing(path, url_path,
                                    has_index=index.is_file(),
                                    is_local=is_local)
    send_response(client, "200 OK", html, head=head)


def handle_client(client, address):
    with ACTIVE:
        try:
            raw = read_request(client)
            if not raw:
                return
            request = Request(raw)
            log(f"\n[{address[0]}] {request.method} {request.path}")
            if not request.valid:
                preview = raw[:100]
                log(f"  -> 400 invalid, raw preview: {preview!r}")
                if preview.startswith(b"\x16\x03"):
                    log("     [TLS ClientHello — client is trying HTTPS]")
                elif preview.startswith(b"PRI * HTTP/2.0"):
                    log("     [HTTP/2 preface — HTTP/1.1 only]")
                elif len(preview) < 10:
                    log("     [very short read — client closed too early]")
                send_response(client, "400 Bad Request",
                              page("400 Bad Request",
                                   "Could not parse request. "
                                   "This server speaks HTTP/1.1 only; "
                                   "use http:// (not https://)."))
                return
            path_only = urlsplit(request.path).path
            client_is_local = is_localhost(address[0])
            if AUTH_ENABLED:
                if path_only in ("/__login", "/__login/"):
                    handle_login(client, address, raw, request)
                    return
                if path_only in ("/__logout", "/__logout/"):
                    handle_logout(client, address, request)
                    return
            if path_only in ("/__browse", "/__browse/"):
                handle_browse(client, address, raw, request)
                return
            if AUTH_ENABLED and not client_is_local:
                # Accept BOTH a session cookie and Authorization: Bearer <token>.
                # The mobile app uses Bearer headers so that media components
                # (expo-image, expo-video) can authenticate their direct
                # requests without needing a shared cookie jar.
                cookies = parse_cookie(request.headers.get("cookie", ""))
                auth_ok = check_session(cookies.get("s_auth"))
                if not auth_ok:
                    auth_header = request.headers.get("authorization", "")
                    if auth_header.lower().startswith("bearer "):
                        bearer = auth_header.split(" ", 1)[1].strip()
                        auth_ok = check_session(bearer)
                if not auth_ok:
                    log("  -> unauthenticated, redirecting to login")
                    next_param = quote(request.path, safe="")
                    send_redirect(
                        client,
                        f"/__login?next={next_param}",
                        status="303 See Other",
                        extra_headers=[("Cache-Control", "no-store")],
                    )
                    return
            if request.method not in ("GET", "HEAD"):
                log("  -> 405 method")
                send_response(client, "405 Method Not Allowed",
                              page("405 Method Not Allowed",
                                   f"Method {escape(request.method)} not allowed."))
                return
            is_head = (request.method == "HEAD")
            status, path = RESOLVER.resolve(request.path)
            log(f"  -> {status}")
            if status == "file":
                send_file(client, path, head=is_head)
            elif status == "directory":
                handle_directory(client, path, request, head=is_head,
                                 is_local=client_is_local)
            elif status == "missing":
                send_response(client, "404 Not Found", not_found(request.path),
                              head=is_head)
            else:
                send_response(client, "403 Forbidden",
                              page("403 Forbidden",
                                   "Access to this path is not allowed."),
                              head=is_head)
        except Exception as error:
            log("Request error:", error)
            try:
                send_response(client, "500 Internal Server Error",
                              page("500 Internal Server Error",
                                   "Something went wrong."))
            except Exception:
                pass
        finally:
            client.close()


# ---------------------------------------------------------------------------
# Server lifecycle
# ---------------------------------------------------------------------------

def start_server(host, port):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((host, port))
    server.listen(50)
    server.settimeout(0.5)
    log("=" * 44)
    log("          S-SERVER")
    log("=" * 44)
    log(f"Root:        {ROOT}")
    log(f"Listen:      http://{host}:{port}")
    log(f"Concurrent:  {MAX_CONCURRENT}")
    log(f"Drain:       {DRAIN_TIMEOUT:.0f}s on shutdown")
    if is_filesystem_root(ROOT):
        log("=" * 44)
        log("  ⚠ WARNING: serving FILESYSTEM ROOT")
        log(f"  {ROOT}")
        log("  Every file and folder on this device is")
        log("  reachable.  Auth gate protects REMOTE")
        log("  access only.  Do NOT expose this port")
        log("  to the public internet.")
        log("=" * 44)
    if AUTH_ENABLED:
        log(f"  ACCESS CODE:  {AUTH_CODE}")
        log("  (enter this from any non-localhost device)")
    else:
        log("  AUTH DISABLED (--no-auth)")
    log("=" * 44)
    log(f"  File picker: http://127.0.0.1:{port}/__browse")
    log("  (localhost only)")
    log("=" * 44)
    if not ROOT.is_dir():
        log(f"WARNING: root directory does not exist: {ROOT}")
    threads = []
    try:
        while True:
            try:
                client, address = server.accept()
            except socket.timeout:
                continue
            t = threading.Thread(
                target=handle_client,
                args=(client, address),
                daemon=True,
            )
            threads.append(t)
            t.start()
            threads = [t for t in threads if t.is_alive()]
    except KeyboardInterrupt:
        active = sum(1 for t in threads if t.is_alive())
        log(f"\nShutting down (draining {active} active, up to "
            f"{DRAIN_TIMEOUT:.0f}s)...")
        deadline = time.monotonic() + DRAIN_TIMEOUT
        for t in threads:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                log("Drain timeout reached; abandoning remaining connections.")
                break
            t.join(timeout=remaining)
        log("Server stopped.")
    finally:
        server.close()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def parse_args():
    p = argparse.ArgumentParser(
        prog="s-server",
        description="S-Server: a tiny HTTP file server for your LAN.",
    )
    p.add_argument("-r", "--root", default=None,
                   help="directory to serve (default: current directory). "
                        "Use -r 'C:\\\\' or -r / to serve the whole device.")
    p.add_argument("-p", "--port", type=int, default=8000,
                   help="port to listen on (default: 8000)")
    p.add_argument("--host", default="0.0.0.0",
                   help="interface to bind (default: 0.0.0.0 = all)")
    p.add_argument("--fs", action="store_true",
                   help="serve the filesystem root "
                        "(C:\\ on Windows, / on Unix/Termux)")
    p.add_argument("--no-auth", action="store_true",
                   help="disable the access-code gate (LAN trust mode)")
    p.add_argument("--code", default=None,
                   help="use a fixed 6-digit access code instead of a random one")
    return p.parse_args()


def main():
    global ROOT, RESOLVER, ACTIVE, PRINT_LOCK
    global AUTH_ENABLED, AUTH_CODE

    args = parse_args()

    if args.fs and args.root is not None:
        print("ERROR: --fs and --root are mutually exclusive", file=sys.stderr)
        sys.exit(2)

    if args.fs:
        args.root = fs_root_path()
    elif args.root is None:
        # Default to the directory the user ran the command from.
        # (Using Path(__file__) here would point inside site-packages
        # after `pip install`, which is wrong and read-only.)
        args.root = Path.cwd()

    try:
        ROOT = Path(args.root).resolve()
    except (OSError, ValueError) as e:
        print(f"ERROR: cannot resolve root {args.root}: {e}", file=sys.stderr)
        sys.exit(2)

    RESOLVER = PathResolver(ROOT)
    ACTIVE = threading.Semaphore(MAX_CONCURRENT)
    PRINT_LOCK = threading.Lock()

    AUTH_ENABLED = not args.no_auth

    if AUTH_ENABLED:
        if args.code:
            if not (len(args.code) == 6 and args.code.isdigit()):
                print("ERROR: --code must be exactly 6 digits", file=sys.stderr)
                sys.exit(2)
            AUTH_CODE = args.code
        else:
            AUTH_CODE = generate_auth_code()

    start_server(args.host, args.port)


if __name__ == "__main__":
    main()