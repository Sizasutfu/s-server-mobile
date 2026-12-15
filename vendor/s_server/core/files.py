"""
Path resolution + MIME detection for S-Server.

This module is the security boundary. Any code that turns a URL into a
filesystem path must go through PathResolver.resolve(), which guarantees
the returned path is inside the configured root.
"""

from pathlib import Path
from urllib.parse import unquote, urlsplit

import mimetypes


class PathResolver:

    def __init__(self, root):
        # .resolve() here makes the root absolute + symlink-free once,
        # so every later comparison is apples-to-apples.
        self.root = Path(root).resolve()

    def resolve(self, url_path):
        """
        Map a URL path to a filesystem location.

        Returns (status, path_or_none). status is one of:

          'file'       -> path is a regular file inside root
          'directory'  -> path is a directory inside root
          'missing'    -> nothing exists at that location
          'forbidden'  -> malformed input, traversal attempt, or escape
        """
        # 1. Drop query string and fragment: /x.txt?y=1#top -> /x.txt
        raw_path = urlsplit(url_path).path

        # 2. URL-decode %20, %2f, etc.   errors='strict' so bad escapes
        #    are rejected instead of silently replaced with U+FFFD.
        try:
            decoded = unquote(raw_path, errors="strict")
        except UnicodeDecodeError:
            return "forbidden", None

        # 3. Reject NUL bytes.  Some filesystem APIs raise on them; some
        #    truncate at NUL, which is a classic bypass on C-based servers.
        if "\x00" in decoded:
            return "forbidden", None

        # 4. Strip leading slash so it's a relative-to-root path.
        relative = decoded.lstrip("/")

        # 5. Resolve ./, ../, and symlinks.  Wrap in try/except because
        #    weird inputs (ex: a device node path) can still raise.
        try:
            candidate = (self.root / relative).resolve()
        except (OSError, ValueError):
            return "forbidden", None

        # 6. THE SAFETY CHECK.  If candidate isn't under root, we bail.
        #    relative_to() raises ValueError when candidate is outside.
        try:
            candidate.relative_to(self.root)
        except ValueError:
            return "forbidden", None

        # 7. What kind of thing is it?
        if not candidate.exists():
            return "missing", None

        if candidate.is_dir():
            return "directory", candidate

        if candidate.is_file():
            return "file", candidate

        # Sockets, FIFOs, devices, broken symlinks...
        return "forbidden", None


# ---------------------------------------------------------------------

# Force mimetypes to initialise its database once, so both the first
# request and subsequent requests behave the same.  On Termux, this may
# read /etc/mime.types; on Windows, it uses the registry + built-ins.
mimetypes.init()


def guess_content_type(path):
    """Return a Content-Type header value for `path`."""

    mime, _encoding = mimetypes.guess_type(str(path))

    if mime is None:
        return "application/octet-stream"

    # Text-ish types need an explicit charset for non-ASCII content.
    if mime.startswith("text/") or mime in (
        "application/javascript",
        "application/json",
        "application/xml",
    ):
        return f"{mime}; charset=utf-8"

    return mime