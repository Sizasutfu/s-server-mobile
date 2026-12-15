"""
Called by Kotlin (PythonServerModule.startServer).

Starts S-Server on a background thread. Returns the auto-generated
6-digit access code immediately so the app UI can display it.
"""
import secrets
import threading
from pathlib import Path

import s_server.cli as cli

_STATE = {"code": None, "started": False}


def start(port=8000, root="/storage/emulated/0"):
    global _STATE
    if _STATE["started"]:
        return _STATE["code"]

    code = f"{secrets.randbelow(1_000_000):06d}"

    root_path = Path(root)
    if not root_path.exists() or not root_path.is_dir():
        # Fallback: app-private files dir — always accessible
        import os
        root_path = Path(os.getcwd())

    cli.AUTH_ENABLED = True
    cli.AUTH_CODE = code
    cli.ROOT = root_path.resolve()
    cli.RESOLVER = cli.PathResolver(cli.ROOT)
    cli.ACTIVE = threading.Semaphore(cli.MAX_CONCURRENT)
    cli.PRINT_LOCK = threading.Lock()

    t = threading.Thread(
        target=cli.start_server,
        args=("0.0.0.0", port),
        daemon=True,
    )
    t.start()

    _STATE["code"] = code
    _STATE["started"] = True
    return code