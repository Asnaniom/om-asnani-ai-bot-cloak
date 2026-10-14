#!/usr/bin/env python3
"""Build a source-only deployment archive; private runtime data is separate."""
import argparse
import pathlib
import tarfile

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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=pathlib.Path, help="output .tar.gz path")
    args = parser.parse_args()
    archive = args.archive.expanduser().resolve()
    archive.parent.mkdir(parents=True, exist_ok=True)
    files = list(included_files())
    with tarfile.open(archive, "w:gz") as bundle:
        for candidate in files:
            bundle.add(candidate, arcname=candidate.relative_to(ROOT).as_posix(), recursive=False)
    print(f"Wrote {archive} with {len(files)} source files")


if __name__ == "__main__":
    main()
