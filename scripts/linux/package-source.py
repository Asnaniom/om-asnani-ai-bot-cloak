#!/usr/bin/env python3
"""Build a source-only deployment archive; private runtime data is separate."""
import argparse
import io
import json
import pathlib
import subprocess
import tarfile
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]
ROOT_FILES = (
    ".env.example", "package.json", "package-lock.json", "requirements-lock.txt",
    "start-dashboard.cjs", "runtime-config.cjs", "browser-session.mjs",
    "bridge-settings.cjs", "profile-lock.cjs", "webinar_messages.yaml.example",
)
SOURCE_DIRS = ("src", "bridge/manager", "bridge/node-bridge", "scripts")
SOURCE_SUFFIXES = {".py", ".js", ".cjs", ".mjs", ".sh", ".html", ".css", ".service", ".md"}
EXCLUDED_PARTS = {"node_modules", "__pycache__", ".venv", "data", "profiles", "browser-cache", ".local", "knowledge", "vector_store"}


def included_files():
    for name in ROOT_FILES:
        candidate = ROOT / name
        if not candidate.is_file() or candidate.is_symlink():
            raise RuntimeError(f"Missing or unsafe required source file: {name}")
        yield candidate
    for directory in SOURCE_DIRS:
        for candidate in sorted((ROOT / directory).rglob("*")):
            relative = candidate.relative_to(ROOT)
            if any(part in EXCLUDED_PARTS for part in relative.parts):
                continue
            if candidate.is_file() and not candidate.is_symlink() and candidate.suffix in SOURCE_SUFFIXES:
                yield candidate


def git(*args):
    return subprocess.run(
        ["git", "-C", str(ROOT), *args], check=True, text=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ).stdout.strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=pathlib.Path, help="output .tar.gz path")
    parser.add_argument("--allow-dirty", action="store_true", help="permit tracked edits and mark the manifest dirty")
    args = parser.parse_args()
    archive = args.archive.expanduser().resolve()
    archive.parent.mkdir(parents=True, exist_ok=True)
    dirty = bool(git("status", "--porcelain", "--untracked-files=no"))
    if dirty and not args.allow_dirty:
        raise RuntimeError("Refusing to package tracked edits; commit them or pass --allow-dirty")
    files = list(included_files())
    manifest = {
        "schema": 1,
        "source_commit": git("rev-parse", "HEAD"),
        "source_ref": git("branch", "--show-current") or "detached",
        "tracked_edits": dirty,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "file_count": len(files),
    }
    payload = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode()
    with tarfile.open(archive, "w:gz") as bundle:
        for candidate in files:
            bundle.add(candidate, arcname=candidate.relative_to(ROOT).as_posix(), recursive=False)
        info = tarfile.TarInfo("DEPLOYMENT_SOURCE.json")
        info.size = len(payload)
        info.mode = 0o644
        bundle.addfile(info, io.BytesIO(payload))
    print(f"Wrote {archive} with {len(files)} source files plus DEPLOYMENT_SOURCE.json")


if __name__ == "__main__":
    main()
