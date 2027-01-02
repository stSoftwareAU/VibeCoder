"""Check for, and offer to install, what building the host program needs.

setup.sh and setup.ps1 run this before any setup step. They check for Python
(this needs it); this owns Rust and the C linker. Everything goes to stderr,
so a setup command's stdout stays its answer. It never runs cargo: the
installer (ensure_vibecoder.py) does the building.
"""

import argparse
import os
import re
import shutil
import subprocess
import sys

# `-I` leaves the script's directory off sys.path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ensure_vibecoder import append_cargo_bin, redact, rust_pin  # noqa: E402

APT = ("sudo", "apt-get", "install", "-y")

# (tool, platform) -> (package manager, argv): package managers only, never a
# remote script. A missing row is manual: Homebrew's rustup is keg-only, the
# macOS linker is the Xcode command line tools (a large interactive download),
# and the Visual Studio Build Tools need a workload choice.
PLANS = {
    # --no-remove: Debian's rustup conflicts with the distribution's rustc and
    # cargo, and -y would otherwise remove them without asking.
    ("Rust", "linux"): ("apt-get", (*APT, "--no-remove", "rustup")),
    ("Rust", "windows"): ("winget", (
        "winget", "install", "--exact", "--id", "Rustlang.Rustup",
        "--source", "winget", "--accept-package-agreements",
        "--accept-source-agreements", "--silent",
    )),
    ("C linker", "linux"): ("apt-get", (*APT, "gcc")),
}

RUST_HINTS = {
    "linux": "Install with: apt install rustup (Debian 13+, Ubuntu 24.04+), "
    "or from https://rustup.rs",
    "darwin": "Install rustup from https://rustup.rs (Homebrew's rustup is "
    "keg-only, so it is not on PATH)",
    "windows": "Install with: winget install --exact --id Rustlang.Rustup, "
    "then re-run setup from a new terminal so PATH includes it",
}

LINKER_HINTS = {
    "linux": "Install with: apt install gcc (or your distribution's C compiler)",
    "darwin": "Install with: xcode-select --install",
    "windows": "Install a MinGW-w64 gcc for the GNU Rust host (or switch "
    "rustup to its MSVC host and install the Visual Studio Build Tools)",
}

MSVC_HINT = (
    "Install the Visual Studio Build Tools with the "
    '"Desktop development with C++" workload'
)


def say(message):
    print(message, file=sys.stderr, flush=True)


def output_of(*argv, timeout=None):
    """The command's stdout, or None when it is missing or fails."""
    try:
        result = subprocess.run(
            argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return result.stdout.decode("utf-8", errors="replace")


def check_rust(platform, checkout):
    """None when the pinned Rust can be had, else (problem, hint)."""
    if output_of("rustup", "--version") is not None:
        return None
    pin = rust_pin(checkout)
    words = (output_of("rustc", "--version") or "").split()
    found = words[1] if len(words) > 1 else None
    if found == pin:
        if shutil.which("cargo"):
            return None
        problem = f"rustc is Rust {pin} but cargo is not on PATH"
    elif found:
        problem = f"rustc {found} is not Rust {pin}"
    else:
        problem = f"Rust {pin} is not installed"
    return f"{problem}, and rustup is not installed", RUST_HINTS[platform]


def windows_rust_host(checkout):
    """The host triple the installer will build for on Windows.

    A rustc that already is the pin builds with its own host; otherwise rustup
    installs the pin for its default host. With neither answer, the installed
    rustc's host, else MSVC, which rustup defaults to.
    """
    def field(text, name):
        match = re.search(rf"^{name}:\s*(\S+)", text or "", re.MULTILINE)
        return match.group(1) if match else None

    rustc = output_of("rustc", "-vV")
    rustc_host = field(rustc, "host")
    if rustc_host and field(rustc, "release") == rust_pin(checkout):
        return rustc_host
    return (
        field(output_of("rustup", "show"), "Default host")
        or rustc_host
        or "x86_64-pc-windows-msvc"
    )


def has_msvc_build_tools():
    """rustc finds the MSVC linker through vswhere, not PATH."""
    program_files = (
        os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)"
    )
    vswhere = os.path.join(
        program_files, "Microsoft Visual Studio", "Installer", "vswhere.exe"
    )
    found = output_of(
        vswhere, "-products", "*", "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property", "installationPath",
    )
    return bool(found and found.strip())


def check_c_linker(platform, checkout):
    """None when Rust has a linker, else (problem, hint)."""
    linkers = ("cc", "gcc", "clang")
    if platform == "windows":
        host = windows_rust_host(checkout)
        # Only a GNU host links with gcc or clang; MSVC ignores PATH.
        if not re.search(r"-gnu(llvm)?$", host):
            if has_msvc_build_tools():
                return None
            return (
                "the Visual Studio C++ build tools are not installed (Rust "
                f"builds for {host}, which links with MSVC)"
            ), MSVC_HINT
        linkers = ("gcc", "clang")
    if any(output_of(linker, "--version") is not None for linker in linkers):
        return None
    return "no C linker is installed", LINKER_HINTS[platform]


CHECKS = {"Rust": check_rust, "C linker": check_c_linker}


def install(tool, argv):
    say(f"Running: {' '.join(argv)}")
    try:
        # The manager's stdout goes to stderr with everything else.
        status = subprocess.run(argv, stdout=sys.stderr).returncode
    except OSError as error:
        say(f"{tool}: `{' '.join(argv)}` could not be run: {redact(str(error))}")
        return False
    if status != 0:
        say(f"{tool}: `{' '.join(argv)}` failed with exit code {status}")
    return status == 0


def confirmed(question):
    sys.stderr.write(f"{question} [y/N] ")
    sys.stderr.flush()
    return sys.stdin.readline().strip().lower() in ("y", "yes")


def bootstrap(platform, checkout, auto_install):
    """The exit status: 0 when both tools are there."""
    reason = None
    if not auto_install:
        if os.environ.get("VIBE_NO_AUTO_INSTALL") == "true":
            reason = "VIBE_NO_AUTO_INSTALL=true is set"
        elif sys.stdin is None or not sys.stdin.isatty():
            reason = "stdin is not a terminal"
    missing = []
    withheld = []
    # Rust first: the Windows linker check depends on the Rust host.
    for tool, check in CHECKS.items():
        fault = check(platform, checkout)
        plan = PLANS.get((tool, platform)) if fault else None
        if plan and output_of(plan[0], "--version", timeout=15) is not None:
            manager, argv = plan
            consent = False
            if auto_install:
                say(f"--auto-install: installing {tool} with {manager}")
                consent = True
            elif reason:
                withheld.append(tool)
            else:
                consent = confirmed(
                    f"{tool}: {fault[0]}. Install it now with "
                    f"{' '.join(argv)}?"
                )
            if consent:
                succeeded = install(tool, argv)
                # The check decides, not the command's exit status.
                fault = check(platform, checkout)
                if fault and succeeded:
                    say(f"{tool}: installed, but the check still fails")
        if fault:
            missing.append((tool, fault))
        else:
            say(f"{tool}: ok")
    for tool, (problem, hint) in missing:
        say(f"{tool}: {problem}. {hint}")
    if withheld:
        say(
            f"Auto-install is available for: {', '.join(withheld)} - the offer "
            f"was withheld because {reason}. Re-run setup from a terminal to "
            "be asked, or pass --auto-install (-AutoInstall for setup.ps1) to "
            "consent in advance."
        )
    return 1 if missing else 0


def main():
    sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(prog="bootstrap_vibecoder.py")
    parser.add_argument("--auto-install", action="store_true")
    parser.add_argument("platform", choices=("linux", "darwin", "windows"))
    parser.add_argument("checkout")
    args = parser.parse_args()
    append_cargo_bin()
    try:
        return bootstrap(args.platform, args.checkout, args.auto_install)
    except (OSError, ValueError, KeyError, TypeError) as error:
        say(f"vibecoder: {redact(str(error))}")
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
