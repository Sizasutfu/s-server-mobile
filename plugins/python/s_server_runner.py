"""
Called by Kotlin (PythonServerModule.startServer / stopServer).

Runs the accept loop directly (instead of calling cli.start_server(), which
blocks forever and only exits on KeyboardInterrupt) so we can check a
threading.Event and shut down cleanly when the user taps "Stop server".

All request handling — auth, listing, file serving, /__login, /__browse — is
delegated to cli.handle_client from the PyPI-installed s-server package.
"""
import os
import secrets
import socket
import threading
from pathlib import Path

import s_server.cli as cli

_STATE = {
    "code": None,
    "started": False,
    "thread": None,
    "stop_event": None,
}


def _serve(host: str, port: int, stop_event: threading.Event) -> None:
    """Accept loop that exits when stop_event is set."""
    try:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((host, port))
        server.listen(50)
        server.settimeout(0.5)
    except Exception:
        import traceback
        traceback.print_exc()
        return

    try:
        cli.log("=" * 44)
        cli.log("          S-SERVER")
        cli.log("=" * 44)
        cli.log(f"Root:        {cli.ROOT}")
        cli.log(f"Listen:      http://{host}:{port}")
        cli.log(f"Access code: {cli.AUTH_CODE}")
        cli.log("=" * 44)

        while not stop_event.is_set():
            try:
                client, address = server.accept()
            except socket.timeout:
                continue
            except OSError:
                # Socket was closed — most likely by stop()
                break
            t = threading.Thread(
                target=cli.handle_client,
                args=(client, address),
                daemon=True,
            )
            t.start()
    except Exception:
        import traceback
        traceback.print_exc()
    finally:
        try:
            server.close()
        except Exception:
            pass


def start(port=8000, root="/storage/emulated/0"):
    """Start the server on a background thread. Returns the 6-digit code."""
    global _STATE

    if _STATE["started"]:
        return _STATE["code"]

    code = f"{secrets.randbelow(1_000_000):06d}"

    root_path = Path(root)
    if not root_path.exists() or not root_path.is_dir():
        root_path = Path(os.getcwd())

    # Populate module globals that cli.handle_client() reads.
    cli.AUTH_ENABLED = True
    cli.AUTH_CODE = code
    cli.ROOT = root_path.resolve()
    cli.RESOLVER = cli.PathResolver(cli.ROOT)
    cli.ACTIVE = threading.Semaphore(cli.MAX_CONCURRENT)
    cli.PRINT_LOCK = threading.Lock()

    stop_event = threading.Event()
    t = threading.Thread(
        target=_serve,
        args=("0.0.0.0", port, stop_event),
        daemon=True,
    )
    t.start()

    _STATE["code"] = code
    _STATE["started"] = True
    _STATE["thread"] = t
    _STATE["stop_event"] = stop_event
    return code


def stop():
    """Signal the accept loop to exit, wait briefly for it, then reset state."""
    global _STATE

    stop_event = _STATE.get("stop_event")
    thread = _STATE.get("thread")

    if stop_event:
        stop_event.set()

    if thread and thread.is_alive():
        thread.join(timeout=3.0)
        if thread.is_alive():
            try:
                cli.log("[s_server_runner] warning: server thread did not exit within 3s")
            except Exception:
                pass

    _STATE["code"] = None
    _STATE["started"] = False
    _STATE["thread"] = None
    _STATE["stop_event"] = None
    return True


def get_ip():
    """Return this device's LAN IPv4, or None if unknown.

    UDP routing trick — connecting a UDP socket to a public IP forces the OS
    to pick the outbound interface (Wi-Fi / cellular / VPN — whichever is the
    default route) without sending any packets. getsockname() then reports the
    local address of that interface.
    """
    for target in (("8.8.8.8", 80), ("1.1.1.1", 80)):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(target)
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
        except Exception:
            pass
        finally:
            try:
                s.close()
            except Exception:
                pass
    return None