"""Build and atomically install the host executable without starting Deno."""

import json
import os
from pathlib import Path
import re
import shutil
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


def run(command, *args, env=None):
    return subprocess.run(
        [str(command), *args], stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=None if env is None else {**os.environ, **env},
    )


def reports_version(command, version):
    result = run(command, "--version")
    banner = result.stdout
    if banner.endswith(b"\n"):
        banner = banner[:-1].removesuffix(b"\r")
    return result.returncode == 0 and banner == f"vibecoder {version}".encode()


def rust_mismatch(rust):
    """The first of rustc and Cargo that is not the pin, with its output, or None.

    Raises FileNotFoundError naming the tool when one is missing.
    """
    for tool in ("rustc", "cargo"):
        try:
            result = run(tool, "--version")
        except FileNotFoundError:
            raise FileNotFoundError(tool) from None
        parts = result.stdout.decode("utf-8", errors="replace").split()
        if result.returncode != 0 or len(parts) < 2 or parts[1] != rust:
            return result
    return None


def select_rust(rust):
    """The Cargo that builds with the pinned Rust, and its environment (Issue #6363).

    The selected rustc and Cargo when they are the pin. Otherwise, when rustup
    is on PATH, the pinned toolchain is installed beside the host's own, and
    its own Cargo builds with its own rustc named in `RUSTC`: a Cargo run
    through `rustup run` can still find another rustc first on PATH. The host's
    default toolchain is left as it was, including having none.
    """
    missing = None
    try:
        mismatch = rust_mismatch(rust)
    except FileNotFoundError as error:
        mismatch, missing = None, str(error)
    if mismatch is None and missing is None:
        return "cargo", {}
    rustup = shutil.which("rustup")
    if rustup is None:
        if missing is not None:
            raise ValueError(
                f"install {missing} and the pinned Rust toolchain {rust} with "
                "a C linker, or install rustup, before starting this host"
            )
        diagnostic(mismatch.stderr or mismatch.stdout)
        raise ValueError(
            f"select Rust {rust} (rustc and Cargo) and a C linker, or install "
            "rustup, before starting this host"
        )
    install_pinned_toolchain(rustup, rust)
    tools = {}
    for tool in ("rustc", "cargo"):
        found = run(rustup, "which", "--toolchain", rust, tool)
        path = found.stdout.decode("utf-8", errors="replace").strip()
        if found.returncode != 0 or not path:
            diagnostic(found.stderr or found.stdout)
            raise ValueError(f"rustup did not provide {tool} for Rust {rust}")
        tools[tool] = path
    mismatch = rust_mismatch_at(rust, tools)
    if mismatch is not None:
        diagnostic(mismatch.stderr or mismatch.stdout)
        raise ValueError(f"rustup did not provide Rust {rust} (rustc and Cargo)")
    return tools["cargo"], {"RUSTC": tools["rustc"]}


def rust_mismatch_at(rust, tools):
    """As rust_mismatch, for the rustc and Cargo at the given paths."""
    for tool in ("rustc", "cargo"):
        result = run(tools[tool], "--version")
        parts = result.stdout.decode("utf-8", errors="replace").split()
        if result.returncode != 0 or len(parts) < 2 or parts[1] != rust:
            return result
    return None


def install_pinned_toolchain(rustup, rust):
    """Install the pin; a host with no default toolchain is left with none.

    `rustup toolchain install` makes the new toolchain the default when none is
    configured, so that state is put back afterwards, whether or not the install
    succeeded. A default that cannot be read stops before anything is
    installed: the installer could not tell whether it was about to set one.
    """
    current = run(rustup, "default")
    no_default = current.returncode != 0 and (
        b"no default toolchain" in current.stderr + current.stdout
    )
    if current.returncode != 0 and not no_default:
        diagnostic(current.stderr or current.stdout)
        raise ValueError(
            f"rustup could not report its default toolchain, so Rust {rust} "
            "was not installed; see above"
        )
    cleared = None
    try:
        install = run(
            rustup, "toolchain", "install", rust,
            "--profile", "minimal", "--no-self-update",
        )
    finally:
        if no_default:
            cleared = run(rustup, "default", "none")
    if install.returncode != 0:
        diagnostic(install.stdout)
        diagnostic(install.stderr)
        raise ValueError(f"rustup could not install Rust {rust}; see above")
    if cleared is not None and cleared.returncode != 0:
        diagnostic(cleared.stderr or cleared.stdout)
        raise ValueError(
            f"rustup made Rust {rust} the default toolchain and could not "
            "clear it again; run `rustup default none`"
        )


def append_cargo_bin():
    """Append rustup's default directory to PATH, after the caller's entries.

    It is not on a cron, launchd, systemd or scheduled-task PATH, and the
    caller's PATH still wins (PR #6321 review).
    """
    cargo_home = os.environ.get("CARGO_HOME")
    if not cargo_home:
        home = os.environ.get("USERPROFILE" if os.name == "nt" else "HOME")
        if not home:
            return
        cargo_home = os.path.join(home, ".cargo")
    # No empty entry: it would put the current directory on PATH.
    os.environ["PATH"] = os.pathsep.join(
        filter(None, [os.environ.get("PATH"), os.path.join(cargo_home, "bin")])
    )


def rust_pin(base):
    """The Rust version container/tools.json pins."""
    with (Path(base) / "container/tools.json").open(encoding="utf-8") as source:
        tools = json.load(source)
    pins = [tool for tool in tools["toolchains"] if tool["id"] == "rust"]
    if len(pins) != 1:
        raise ValueError("expected one Rust pin in container/tools.json")
    return stable_version(pins[0]["version"])


def ensure_host_vibecoder(checkout, bin_directory):
    base = Path(os.path.abspath(checkout))
    bin_directory = Path(os.path.abspath(bin_directory))
    manifest = base / "container/vibecoder/Cargo.toml"
    version = package_version(manifest)
    name = "vibecoder.exe" if os.name == "nt" else "vibecoder"
    installed = bin_directory / name
    if installed.is_dir():
        raise ValueError(f"installation failed: destination is a directory: {installed}")
    try:
        if reports_version(installed, version):
            return installed
    except OSError:
        pass  # Missing or unrunnable installed bytes are what a rebuild replaces.

    rust = rust_pin(base)
    cargo, cargo_env = select_rust(rust)

    bin_directory.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".vibecoder-build.", dir=bin_directory
    ) as stage:
        target = Path(stage) / "target"
        result = run(
            cargo, "build", "--release", "--locked",
            "--manifest-path", str(manifest), "--target-dir", str(target),
            env=cargo_env or None,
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


_WORD = (
    r"(?:token|secret|password|passwd|credential|api[_ -]?key|"
    r"access[_ -]?key|private[_ -]?key|bearer|basic)"
)
# Only a label that introduces a value, so a word inside a path or prose, such
# as `/secret/target` or `My Secret Files`, is not one: an assignment (`=` or
# `:` after the label and any closing quote, emphasis, backtick or `>`), a flag
# whose name holds the word (`--token value`, `--registry-token value`,
# `--authtoken value`, also after a quote or backtick) or an auth scheme
# (`Bearer value`, `Authorization: Basic`, or `Basic` before an encoded value).
LABEL = re.compile(
    r"(?i)(?P<assign>" + _WORD + r"[A-Za-z0-9_-]*[\"'*`>]*(?=\s*[:=]))"
    r"|(?<![A-Za-z0-9_-])--?(?P<flag>[A-Za-z0-9_-]{0,63}?" + _WORD
    + r"[A-Za-z0-9_-]*(?=\s|$))"
    r"|(?P<scheme>\bbearer(?=\s|$))"
    r"|authorization:\s*(?P<basic>basic(?=\s|$))"
    r"|(?P<encoded>\bbasic(?=\s+[A-Za-z0-9+/]{16}))"
)


def label_start(match):
    """Where masking starts: the flag's name or the label word, not dashes."""
    return next(match.start(g)
                for g in ("assign", "flag", "scheme", "basic", "encoded")
                if match.group(g) is not None)


def track_quote(text, quote):
    """The quote still open after masked text, given the one open before it.

    A quote opens where a value starts (after whitespace, `=` or `:`, or at the
    start of the text), so an apostrophe in a word does not. A backslash
    escapes the next character, so `\\"` does not close a double quote, and
    in single quotes a doubled `''` or the shell idiom `'\\''` does not close
    the value either.
    """
    index = 0
    while index < len(text):
        char = text[index]
        if quote:
            if char == "\\":
                index += 1
            elif char == quote == "'" and text.startswith("''", index):
                index += 1
            elif char == quote == "'" and text.startswith("'\\''", index):
                index += 3
            elif char == quote:
                quote = None
        elif char in "\"'" and (index == 0 or text[index - 1] in " \t=:"):
            quote = char
        index += 1
    return quote


# A Cargo or rustc message line, which ends the masking a label starts.
MESSAGE = re.compile(r"(?i)[ =|]*(?:error(?:\[E[0-9]{4}\])?|warning|note|help|caused by):")


def mask_labelled(text):
    """Mask from a label to the next Cargo message, as its value may wrap.

    A quoted value stays masked to its closing quote, even across a line that
    looks like a Cargo message. The quote may open on the label's line, after
    a later label on it, or on a following masked line.
    """
    # Even items are lines; odd items are the line breaks.
    parts = re.split(r"([\r\n]+)", text)
    masking = False
    quote = None
    for index in range(0, len(parts), 2):
        line = parts[index]
        if quote:
            parts[index] = "***REDACTED***" if line.strip() else line
            quote = track_quote(line, quote)
            continue
        if MESSAGE.match(line):
            masking = False
        label = LABEL.search(line)
        if masking and line.strip():
            parts[index] = "***REDACTED***"
            quote = track_quote(line.lstrip(), None)
        elif label:
            start = label_start(label)
            parts[index] = line[:start] + "***REDACTED***"
            masking = True
            quote = track_quote(line[label.end():], None)
    return "".join(parts)


def redact(text):
    """Conservatively mask diagnostics without needing the worker runtime."""
    # Bootstrap cannot call the Deno redactor. Mask from each label to the next
    # Cargo message; long or wrapped runs are masked below.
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
        append_cargo_bin()
        print(ensure_host_vibecoder(sys.argv[1], sys.argv[2]))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(
            f"vibecoder: {redact(str(error))} (previous executable preserved)",
            file=sys.stderr,
        )
        sys.exit(1)
