#!/usr/bin/env python3
"""Point the local isymcp launcher at this worktree without activating admin."""
import argparse
import os
from pathlib import Path
import shlex
import stat
import time

parser = argparse.ArgumentParser()
parser.add_argument("--expected-target", required=True, help="current isymcp.ts path, to prevent replacing an unexpected launcher")
args = parser.parse_args()
launcher = Path.home() / ".local/bin/isymcp"
current = launcher.lstat()
if not stat.S_ISREG(current.st_mode) or current.st_uid != os.getuid():
    raise SystemExit("launcher is not a regular file owned by the current user")
expected = f'#!/usr/bin/env bash\nexec bun run {shlex.quote(args.expected_target)} "$@"\n'.encode()
original = launcher.read_bytes()
if original != expected:
    raise SystemExit("launcher changed or has an unexpected target; nothing installed")
target = Path(__file__).resolve().parent.parent / "src/isymcp.ts"
if not target.is_file():
    raise SystemExit("worktree entrypoint not found")
replacement = f'#!/usr/bin/env bash\nexec bun run {shlex.quote(str(target))} "$@"\n'.encode()
backup = launcher.with_name(f"isymcp.before-admin-{time.time_ns()}")
with backup.open("xb") as stream:
    stream.write(original)
    stream.flush()
    os.fsync(stream.fileno())
os.chmod(backup, stat.S_IMODE(current.st_mode))
temporary = launcher.with_name(f".isymcp-admin-{os.getpid()}")
fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, stat.S_IMODE(current.st_mode))
with os.fdopen(fd, "wb") as stream:
    stream.write(replacement)
    stream.flush()
    os.fsync(stream.fileno())
if launcher.read_bytes() != original:
    raise SystemExit(f"launcher changed during install; retained backup {backup} and candidate {temporary}")
os.replace(temporary, launcher)
print(f"Launcher installed: {launcher}\nPrevious launcher preserved: {backup}\nAdmin remains off.")
