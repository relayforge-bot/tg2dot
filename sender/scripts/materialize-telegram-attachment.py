#!/usr/bin/env python3
"""Materialize a bounded MCP attachment envelope from stdin, without any network."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import termios

LIMIT = 10 * 1024 * 1024
# Base64 is 4 bytes per three input bytes, plus bounded JSON metadata.
BASE64_LIMIT = 4 * ((LIMIT + 2) // 3)
ENVELOPE_LIMIT = BASE64_LIMIT + 16_384
EXTENSIONS = {"video/mp4": ".mp4", "video/webm": ".webm", "text/plain": ".txt", "application/pdf": ".pdf", "application/zip": ".zip", "audio/ogg": ".ogg", "audio/wav": ".wav", "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/flac": ".flac", "audio/webm": ".webm", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif"}


def main():
    if len(sys.argv) != 2:
        raise ValueError("destination_required")
    destination = Path(sys.argv[1]).resolve(strict=True)
    if not destination.is_dir():
        raise ValueError("destination_directory_required")
    print("Ready for bounded attachment JSON on stdin (input is hidden).", flush=True)
    raw = sys.stdin.buffer.readline(ENVELOPE_LIMIT + 1)
    if len(raw) > ENVELOPE_LIMIT or not raw.endswith(b"\n"):
        raise ValueError("attachment_envelope_too_large")
    item = json.loads(raw)
    if not isinstance(item, dict) or set(item) != {"data_base64", "size_bytes", "sha256", "mime_type"}:
        raise ValueError("invalid_attachment_envelope")
    if type(item["size_bytes"]) is not int or not 0 <= item["size_bytes"] <= LIMIT:
        raise ValueError("attachment_too_large")
    if not isinstance(item["sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]):
        raise ValueError("invalid_attachment_hash")
    if not isinstance(item["mime_type"], str) or not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", item["mime_type"]):
        raise ValueError("invalid_attachment_type")
    if not isinstance(item["data_base64"], str):
        raise ValueError("invalid_attachment_bytes")
    if len(item["data_base64"]) > BASE64_LIMIT:
        raise ValueError("attachment_too_large")
    data = base64.b64decode(item["data_base64"], validate=True)
    if len(data) > LIMIT:
        raise ValueError("attachment_too_large")
    digest = hashlib.sha256(data).hexdigest()
    if len(data) != item["size_bytes"] or digest != item["sha256"]:
        raise ValueError("attachment_integrity_mismatch")
    path = destination / (digest + EXTENSIONS.get(item["mime_type"], ".bin"))
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(data)
    except FileExistsError:
        if path.is_symlink() or not path.is_file() or path.stat().st_size != len(data) or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("existing_attachment_conflict")
    print(json.dumps({"ok": True, "path": str(path), "size_bytes": len(data), "sha256": digest, "mime_type": item["mime_type"]}), flush=True)


settings = None
try:
    if sys.stdin.isatty():
        settings = termios.tcgetattr(sys.stdin.fileno())
        hidden = list(settings)
        hidden[3] &= ~(termios.ECHO | termios.ICANON)
        termios.tcsetattr(sys.stdin.fileno(), termios.TCSANOW, hidden)
    main()
except Exception as error:
    code = str(error) if isinstance(error, ValueError) and re.fullmatch(r"[a-z_]+", str(error)) else "attachment_materialization_failed"
    print(json.dumps({"ok": False, "code": code}), flush=True)
    sys.exit(1)
finally:
    if settings is not None:
        termios.tcsetattr(sys.stdin.fileno(), termios.TCSANOW, settings)
