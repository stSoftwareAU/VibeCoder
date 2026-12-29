#!/usr/bin/env python3
"""Reject Rust changes without a stable version above main; never edit versions."""

import pathlib
import re
import subprocess
import sys
import tomllib


def git(*args):
    return subprocess.run(
        ["git", *args], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=60,
    ).stdout


def package_version(text):
    package = tomllib.loads(text)["package"]
    if package["name"] != "vibecoder":
        raise ValueError("expected package vibecoder")
    version = package["version"]
    if not isinstance(version, str) or not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
        raise ValueError("expected a stable major.minor.patch package version")
    return version


def check():
    # Fetch explicitly: the worker and CI may have only one reachable commit.
    ref = "refs/remotes/origin/vibecoder-version-main"
    git("fetch", "--no-tags", "--depth=1", "origin", f"+refs/heads/main:{ref}")
    manifest = "container/vibecoder/Cargo.toml"
    version = package_version(pathlib.Path(manifest).read_text())
    previous = package_version(git("show", f"{ref}:{manifest}").decode())
    lock = tomllib.loads(pathlib.Path("container/vibecoder/Cargo.lock").read_text())
    packages = [p for p in lock["package"] if p["name"] == "vibecoder"]
    if len(packages) != 1 or packages[0]["version"] != version:
        raise ValueError("Cargo.lock must record the Cargo.toml package version")
    paths = git("diff", "--no-renames", "--name-only", "-z", ref, "HEAD").decode().split("\0")
    changed = any(
        p.startswith("container/vibecoder/src/")
        or p in (manifest, "container/vibecoder/Cargo.lock") for p in paths
    )
    if changed and tuple(map(int, version.split("."))) <= tuple(map(int, previous.split("."))):
        raise ValueError(f"Rust changes require a version above main's {previous}; found {version}")
    print(f"version_changed={str(version != previous).lower()}")


if __name__ == "__main__":
    try:
        check()
    except subprocess.CalledProcessError as error:
        print(f"Rust version gate: git failed: {error.stderr.decode().strip()}", file=sys.stderr)
        sys.exit(1)
    except subprocess.TimeoutExpired:
        print("Rust version gate: git timed out after 60 seconds", file=sys.stderr)
        sys.exit(1)
    except (KeyError, ValueError, OSError, TypeError) as error:
        print(f"Rust version gate: {error}", file=sys.stderr)
        sys.exit(1)
