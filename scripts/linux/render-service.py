#!/usr/bin/env python3
"""Render the systemd unit with validated absolute VM paths."""
import argparse
import pathlib

TEMPLATE = pathlib.Path(__file__).with_name("cloak-dashboard.service")


def absolute(value, label):
    path = pathlib.Path(value)
    if not path.is_absolute() or "\n" in value:
        raise argparse.ArgumentTypeError(f"{label} must be an absolute path")
    return str(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user", required=True)
    parser.add_argument("--app-root", required=True)
    parser.add_argument("--node-bin", required=True)
    parser.add_argument("--output", required=True, type=pathlib.Path)
    args = parser.parse_args()
    if not args.user.replace("-", "").replace("_", "").isalnum() or "/" in args.user:
        parser.error("user must be a simple system user name")
    app_root = absolute(args.app_root, "app root")
    node_bin = absolute(args.node_bin, "node binary")
    rendered = TEMPLATE.read_text().replace("@RUN_USER@", args.user).replace("@APP_ROOT@", app_root).replace("@NODE_BIN@", node_bin)
    if "@" in rendered:
        parser.error("service template still contains placeholders")
    args.output.write_text(rendered)
    args.output.chmod(0o644)
    print(args.output)


if __name__ == "__main__":
    main()
