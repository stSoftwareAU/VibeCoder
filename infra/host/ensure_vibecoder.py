"""Build and atomically install the host executable without starting Deno."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

try:
    import tomllib
except ImportError:
    sys.exit("vibecoder: install Python 3.11 or newer (previous executable preserved)")


def stable_version(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", value
    ):
        raise ValueError("expected a stable major.minor.patch package version")
    return value


def package_version(manifest):
    with manifest.open("rb") as source:
        package = tomllib.load(source).get("package")
    if not isinstance(package, dict) or package.get("name") != "vibecoder":
        raise ValueError("expected package vibecoder")
    return stable_version(package.get("version"))


def run(command, *args):
    return subprocess.run(
        [str(command), *args], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )


def reports_version(command, version):
    try:
        result = run(command, "--version")
    except OSError:
        # Missing, not executable, truncated or built for another architecture.
        return False
    banner = result.stdout
    if banner.endswith(b"\n"):
        banner = banner[:-1].removesuffix(b"\r")
    return result.returncode == 0 and banner == f"vibecoder {version}".encode()


def ensure_host_vibecoder(checkout, bin_directory):
    base = Path(os.path.abspath(checkout))
    bin_directory = Path(os.path.abspath(bin_directory))
    manifest = base / "container/vibecoder/Cargo.toml"
    version = package_version(manifest)
    name = "vibecoder.exe" if os.name == "nt" else "vibecoder"
    installed = bin_directory / name
    if installed.is_dir():
        raise ValueError(f"installation failed: destination is a directory: {installed}")
    if reports_version(installed, version):
        return installed

    with (base / "container/tools.json").open(encoding="utf-8") as source:
        tools = json.load(source)
    pins = [tool for tool in tools["toolchains"] if tool["id"] == "rust"]
    if len(pins) != 1:
        raise ValueError("expected one Rust pin in container/tools.json")
    rust = stable_version(pins[0]["version"])
    for tool in ("rustc", "cargo"):
        try:
            result = run(tool, "--version")
        except FileNotFoundError:
            raise ValueError(
                f"install {tool} and the pinned Rust toolchain with a C linker "
                "before starting this host"
            ) from None
        parts = result.stdout.decode("utf-8", errors="replace").split()
        if result.returncode != 0 or len(parts) < 2 or parts[1] != rust:
            diagnostic(result.stderr or result.stdout)
            raise ValueError(
                f"select Rust {rust} (rustc and Cargo) and a C linker "
                "before starting this host"
            )

    bin_directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".vibecoder-build.", dir=bin_directory
    ) as stage:
        target = Path(stage) / "target"
        result = run(
            "cargo", "build", "--release", "--locked",
            "--manifest-path", str(manifest), "--target-dir", str(target),
        )
        diagnostic(result.stdout)
        diagnostic(result.stderr)
        if result.returncode != 0:
            raise ValueError(
                f"build failed; install Rust {rust} and a C linker, then retry"
            )
        candidate = target / "release" / name
        if not reports_version(candidate, version):
            raise ValueError(f"built executable did not report vibecoder {version}")
        # Same-filesystem replacement commits the bytes and version together.
        os.replace(candidate, installed)
    return installed


def diagnostic(data):
    if data:
        print(redact(data.decode("utf-8", errors="replace")).rstrip(), file=sys.stderr)


LABEL = re.compile(
    r"(?i)(?:token|secret|password|passwd|credential|api[_ -]?key|"
    r"access[_ -]?key|private[_ -]?key|bearer|basic)"
)


def mask_labelled(text):
    """Mask labelled suffixes, and the next line when the value is on it."""
    # Even items are lines; odd items are the line breaks (blank lines included).
    parts = re.split(r"([\r\n]+)", text)
    pending = False
    for index in range(0, len(parts), 2):
        line = parts[index]
        if not line.strip():
            continue
        labels = list(LABEL.finditer(line))
        opens = bool(labels) and value_follows(line, labels[-1])
        if pending:
            parts[index] = "***REDACTED***"
        elif labels:
            parts[index] = line[:labels[0].start()] + "***REDACTED***"
        pending = opens
    return "".join(parts)


def value_follows(line, label):
    """Whether the line ends at its last label, leaving the value to come."""
    rest = line[label.end():]
    # Only the rest of the key, then an assignment separator and quotes.
    if re.fullmatch(r"""[A-Za-z0-9_-]*["' \t]*[:=]["' \t]*""", rest):
        return True
    if not re.fullmatch(r"[A-Za-z0-9_-]*[ \t]*", rest):
        return False
    words = line[:label.start()].replace("\t", " ").split(" ")
    return words[-1].startswith("--")


def redact(text):
    """Conservatively mask diagnostics without needing the worker runtime."""
    # Bootstrap cannot call the Deno redactor. Mask each labelled line's suffix
    # without deleting unrelated diagnostics; long or wrapped runs are masked below.
    text = mask_labelled(text)
    text = re.sub(
        r"([a-zA-Z][a-zA-Z0-9+.-]{0,63}://)[^/\s:@]+:[^/\s@]+@",
        r"\1***REDACTED***@", text,
    )
    text = re.sub(r"[A-Za-z0-9+/=_-]{20,}", "***REDACTED***", text)

    def mask_wrapped(match):
        value = match.group()
        if len(value.replace("\r", "").replace("\n", "")) >= 20:
            return "***REDACTED***"
        return value

    wrapped = r"[A-Za-z0-9+/=_-]{4,}(?:\r?\n[A-Za-z0-9+/=_-]{4,})*"
    # Mask complete lines first so a preceding diagnostic word is not joined
    # to the value. The second pass also covers runs starting within a line.
    text = re.sub("(?m)^" + wrapped, mask_wrapped, text)
    return re.sub(wrapped, mask_wrapped, text)


if __name__ == "__main__":
    # Paths and diagnostics cross a pipe to both launchers, including Windows
    # hosts whose default redirected encoding cannot represent the user's name.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        if len(sys.argv) != 3:
            raise ValueError("usage: ensure_vibecoder.py checkout bin-directory")
        print(ensure_host_vibecoder(sys.argv[1], sys.argv[2]))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(
            f"vibecoder: {redact(str(error))} (previous executable preserved)",
            file=sys.stderr,
        )
        sys.exit(1)
