"""Exercise installed launchers outside the checkout. The invalid ID stops before conversation creation."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import mkdtemp
import time

WINDOWS = os.name == "nt"
NODE = shutil.which("node")
NPM = shutil.which("npm.cmd" if WINDOWS else "npm")


def run(command, cwd, **options):
    return subprocess.run(command, cwd=cwd, timeout=480, check=True, **options)


def check_launch(command, directory, env):
    if WINDOWS:
        # Both Windows npm shims have to propagate child status with redirected streams.
        if command.suffix == ".ps1":
            invocation = ["pwsh", "-NoProfile", "-File", command]
        else:
            invocation = [command]
    else:
        invocation = [command]
    version = run([*invocation, "--version"], directory, env=env, input=b"", stdout=subprocess.PIPE)
    if version.stdout.decode().strip() != expected:
        raise ValueError(f"Unexpected version from {command}")
    if WINDOWS:
        return
    import pty
    import termios

    master, slave = pty.openpty()
    with os.fdopen(master, "rb", buffering=0) as output, os.fdopen(slave, "r+b", buffering=0) as tty:
        before = termios.tcgetattr(tty)
        child = subprocess.run([command, "--session-id", "../invalid"], env=env, cwd=directory,
                               stdin=tty, stdout=tty, stderr=tty, timeout=35)
        if child.returncode != 1 or before != termios.tcgetattr(tty):
            raise ValueError(f"Bad status or terminal mode from {command}")
        tty.close()
        if b"Volt:" not in output.read(4096):
            raise ValueError(f"Missing view diagnostic from {command}")


expected = json.loads(Path("packages/coding-agent/package.json").read_text())["version"]
archive = Path(sys.argv[1]).resolve()
work = Path(mkdtemp(prefix="volt smoke "))
try:
    prefix = work / "installed"
    for package in ("ai", "protocol", "agent", "tui", "coding-agent"):
        run([NPM, "pack", "--silent", "--ignore-scripts", "--workspace", f"packages/{package}",
             "--pack-destination", work], Path.cwd())
    # Resolve all five unpublished packages together before asking npm for its global shims.
    package_dir = work / "node_modules/@hansjm10/volt-coding-agent"
    flags = ["--no-audit", "--no-fund", "--ignore-scripts"]
    run([NPM, "install", *flags, "--prefix", work, *work.glob("*.tgz")], work)
    run([NPM, "install", "--global", *flags, "--prefix", prefix, package_dir], work)
    shutil.unpack_archive(archive, work / "standalone")
    npm_bin = prefix if WINDOWS else prefix / "bin"
    standalone = work / "standalone" / ("volt.exe" if WINDOWS else "volt/volt")
    cli = package_dir / "dist/core/npm/cli.js"
    platform = subprocess.check_output([NODE, "-p", "process.platform+'-'+process.arch"], text=True).strip()
    launcher = cli.parent / "terminal" / platform / ("volt-ui.exe" if WINDOWS else "volt-ui")
    if not os.access(launcher, os.X_OK):
        raise ValueError("Missing installed executable")
    if platform.startswith("linux-"):
        if "INTERP" in subprocess.check_output(["readelf", "-l", launcher], text=True):
            raise ValueError("The Linux npm launcher must be static")
    env = {**os.environ, "VOLT_OFFLINE": "1", "VOLT_CODING_AGENT_DIR": str(work / "agent")}
    for var in ("VOLT_SHARED_UI", "NODE_OPTIONS", "VOLT_STARTUP_BENCHMARK"):
        env.pop(var, None)
    # Also execute the adapter itself from the installed package on headless Windows runners.
    direct = run([launcher, NODE, cli, "--version"], work, env=env, input=b"", stdout=subprocess.PIPE)
    if direct.stdout.decode().strip() != expected:
        raise ValueError("Broken direct adapter route")
    if WINDOWS:
        check_launch(npm_bin / "volt.cmd", work, env)
        check_launch(npm_bin / "volt.ps1", work, env)
    else:
        check_launch(npm_bin / "volt", work, env)
    check_launch(standalone, work, env)
    hosts = work / "agent/terminal-hosts"
    if not WINDOWS and len(list(hosts.glob("*.json"))) != 2:
        raise ValueError("Expected separate npm and standalone renderers")
    for _ in range(150):
        if not list(hosts.glob("*.json")):
            break
        time.sleep(0.1)
    else:
        raise ValueError("Renderers failed to retire")
finally:
    # Windows scanners can briefly hold files after npm exits.
    for attempt in range(5):
        try:
            shutil.rmtree(work)
            break
        except OSError:
            if not WINDOWS or attempt == 4:
                raise
            time.sleep(1)
