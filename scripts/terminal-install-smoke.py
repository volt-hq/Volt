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
    version = run([command, "--version"], directory, env=env, input=b"", stdout=subprocess.PIPE)
    if version.stdout.decode().strip() != expected:
        raise ValueError(f"Unexpected version from {command}")
    if WINDOWS:
        return
    import pty
    import select
    import termios

    def normalize_termios(attrs):
        # macOS sets the kernel state bit PENDIN when switching back to canonical mode.
        return [*attrs[:3], attrs[3] & ~getattr(termios, "PENDIN", 0), *attrs[4:]]

    master, slave = pty.openpty()
    with os.fdopen(master, "rb", buffering=0) as output, os.fdopen(slave, "r+b", buffering=0) as tty:
        before = normalize_termios(termios.tcgetattr(tty))
        child = subprocess.run([command, "--session-id", "../invalid"], env=env, cwd=directory,
                               stdin=tty, stdout=tty, stderr=tty, timeout=35)
        after = normalize_termios(termios.tcgetattr(tty))
        if child.returncode != 1 or before != after:
            raise ValueError(
                f"Bad status or terminal mode from {command}: rc={child.returncode}, before={before}, after={after}"
            )
        # Drain the PTY master before closing the slave; on macOS closing the last slave returns EOF immediately.
        chunks = []
        while select.select([output], [], [], 0.2)[0]:
            try:
                chunk = output.read(4096)
            except OSError:
                break
            if not chunk:
                break
            chunks.append(chunk)
        tty.close()
        captured = b"".join(chunks)
        if b"Volt:" not in captured:
            raise ValueError(f"Missing view diagnostic from {command}: {captured!r}")


def check_windows_update(prefix, setup, shims, stock, env):
    # Keep the package manager and update check offline. Simulate npm replacing its
    # three launchers and leave a marker in the new helper to prove it ran.
    agent = work / "update-agent"
    agent.mkdir()
    manager = work / "npm-fixture.cjs"
    manager.write_text("""
const fs = require("node:fs"), path = require("node:path");
const [prefix, setup, command, ...args] = process.argv.slice(2);
if (command === "root") {
  console.log(path.join(prefix, "node_modules"));
} else if (command === "install" && args.includes("--ignore-scripts")) {
  if (process.env.FAIL_UPDATE) process.exit(1);
  for (const name of ["volt", "volt.cmd", "volt.ps1"]) {
    fs.copyFileSync(path.join(__dirname, name + ".stock"), path.join(prefix, name));
  }
  fs.appendFileSync(setup, '\\nimport { writeFileSync } from "node:fs"; writeFileSync("reactivated", "yes");');
} else process.exit(2);
""")
    for shim, content in zip(shims, stock):
        (work / (shim.name + ".stock")).write_bytes(content)
    (agent / "settings.json").write_text(json.dumps({"npmCommand": [NODE, str(manager), str(prefix), str(setup)]}))
    update_env = {**env, "VOLT_CODING_AGENT_DIR": str(agent), "npm_config_offline": "true", "npm_config_prefix": str(prefix)}
    update = [shims[0], "update", "--self", "--force"]
    before = [shim.read_bytes() for shim in shims]
    failed = subprocess.run(update, cwd=work, timeout=60, env={**update_env, "FAIL_UPDATE": "1"}, capture_output=True)
    if not failed.returncode or b"Updating volt" not in failed.stdout or [shim.read_bytes() for shim in shims] != before:
        raise ValueError("Failed update modified the npm launchers")
    run(update, work, env=update_env)
    if not (work / "reactivated").exists() or [shim.read_bytes() for shim in shims] != before:
        raise ValueError("Update did not restore activation from the new package")


def check_windows_shims(prefix, package, launcher, env):
    setup = package / "dist/cli/windows-npm-setup.js"
    cli = package / "dist/core/npm/cli.js"
    probe = [NODE, cli.with_name("windows-terminal.js"), NODE]
    shims = [prefix / name for name in ("volt.cmd", "volt.ps1", "volt")]
    stock = [shim.read_bytes() for shim in shims]
    enable = [NODE, setup, "enable", prefix]
    shims[2].write_bytes(stock[2] + b"# edited\n")
    rejected = subprocess.run(enable, cwd=work, env=env, timeout=20, capture_output=True)
    if not rejected.returncode or [shim.read_bytes() for shim in shims] != [*stock[:2], stock[2] + b"# edited\n"]:
        raise ValueError("Activation changed customized launchers")
    shims[2].write_bytes(stock[2])
    other = work / "other prefix"
    other.mkdir()
    mismatch = subprocess.run([NODE, setup, "enable", other], cwd=work, env=env, timeout=20, capture_output=True)
    if not mismatch.returncode or list(other.iterdir()) or [shim.read_bytes() for shim in shims] != stock:
        raise ValueError("Activation crossed global prefixes")
    # Deny deletion on the second shim. The first replacement must roll back.
    with shims[1].open("rb"):
        locked = subprocess.run(enable, cwd=work, env=env, timeout=20, capture_output=True)
    if not locked.returncode or [shim.read_bytes() for shim in shims] != stock:
        raise ValueError("Partial launcher activation was not rolled back")
    run(enable, work, env=env)
    if any(b"windows-terminal.js" not in shim.read_bytes() for shim in shims):
        raise ValueError("Incomplete Windows npm activation")

    # Use real console handles even in a headless runner. The probe must never attach.
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE

    def route(expected_code, *args, **extra):
        result = subprocess.run([*probe, *args], cwd=work, env={**env, **extra}, timeout=20,
                                startupinfo=startup, creationflags=subprocess.CREATE_NEW_CONSOLE)
        if result.returncode != expected_code:
            raise ValueError(f"Unexpected Windows terminal route {result.returncode} for {args}")

    route({"win32-x64": 64, "win32-arm64": 65}[platform], "--profile", "work", "quoted prompt")
    route(0, "--api-key", "fixture")
    route(0, "daemon", "status")
    route(0, VOLT_SHARED_UI="0")
    route(0, VOLT_STARTUP_BENCHMARK="1")
    run(probe, work, env=env, input=b"", stdout=subprocess.PIPE)
    checksum = launcher.with_suffix(".exe.sha256")
    digest = checksum.read_bytes()
    checksum.write_text("0" * 64)
    route(1)
    checksum.write_bytes(digest)
    missing = launcher.rename(launcher.with_suffix(".missing"))
    route(0)
    missing.rename(launcher)

    # A preload must run once in the actual CLI, including if it exits with a probe code.
    (work / "preload.cjs").write_text(
        'require("node:fs").appendFileSync("calls", JSON.stringify(process.argv.slice(1))+"\\n");'
        'process.stdout.write(require("node:fs").readFileSync(0));process.exitCode=64;process.exit();')
    git_path = Path(shutil.which("git")).resolve()
    git_bash = next(
        (
            candidate
            for parent in git_path.parents
            for candidate in (parent / "bin/bash.exe", parent / "usr/bin/bash.exe")
            if candidate.is_file()
        ),
        None,
    )
    if git_bash is None:
        bash = shutil.which("bash")
        if not bash:
            raise FileNotFoundError(f"Could not locate Git Bash from {git_path}")
        git_bash = Path(bash)
    invocations = [
        [shims[0]],
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", shims[1]],
    ]
    pwsh = shutil.which("pwsh")
    if pwsh:
        invocations.append([pwsh, "-NoProfile", "-File", shims[1]])
    invocations.append([git_bash, shims[2]])
    for invocation in invocations:
        version = run([*invocation, "--version"], work, env=env, input=b"", stdout=subprocess.PIPE)
        if version.stdout.decode().strip() != expected:
            raise ValueError(f"Broken installed shim {invocation}")
        calls = work / "calls"
        calls.unlink(missing_ok=True)
        # Windows PowerShell 5.1 (-File) mangles non-ASCII arguments under redirected stdio and
        # prepends a UTF-8 BOM when piping $input to native executables; cmd, pwsh, and Git Bash keep both intact.
        legacy_ps = invocation[0] == "powershell.exe"
        args = ["--profile", "work", "a quoted argument", "plain" if legacy_ps else "naïve"]
        child = subprocess.run([*invocation, *args], cwd=work, timeout=30, input=b"stdin\r\n",
                               env={**env, "NODE_OPTIONS": "--require=./preload.cjs"}, stdout=subprocess.PIPE)
        argv = json.loads(calls.read_text(encoding="utf-8"))
        stdout = child.stdout.removeprefix(b"\xef\xbb\xbf") if legacy_ps else child.stdout
        if (child.returncode != 64 or stdout.strip() != b"stdin" or
                Path(argv[0]).resolve() != cli.resolve() or argv[1:] != args):
            raise ValueError(
                f"Incorrect argument, stdin or exit handling in {invocation}: "
                f"rc={child.returncode}, stdout={child.stdout!r}, argv={argv!r}, expected_cli={cli.resolve()!r}"
            )

    run([NODE, setup, "disable", prefix], work, env=env)
    if stock != [shim.read_bytes() for shim in shims]:
        raise ValueError("Failed to restore npm launchers")
    run(enable, work, env=env)
    check_windows_update(prefix, setup, shims, stock, env)
    run([NPM, "uninstall", "--global", "--prefix", prefix, *flags, "@hansjm10/volt-coding-agent"], work)
    if any(shim.exists() for shim in shims):
        raise ValueError("npm did not remove its launchers")


expected = json.loads(Path("packages/coding-agent/package.json").read_text())["version"]
archive = Path(sys.argv[1]).resolve()
work = Path(mkdtemp(prefix="volt smoke ")).resolve()
try:
    prefix = work / ("installed Δ" if WINDOWS else "installed")
    for package in ("ai", "protocol", "agent", "tui", "coding-agent"):
        run([NPM, "pack", "--silent", "--ignore-scripts", "--workspace", f"packages/{package}",
             "--pack-destination", work], Path.cwd())
    # Resolve all five unpublished packages together before asking npm for its global shims.
    flags = ["--no-audit", "--no-fund", "--ignore-scripts"]
    package_dir = (prefix if WINDOWS else work) / "node_modules/@hansjm10/volt-coding-agent"
    if WINDOWS:
        # Activation refuses linked packages. Install the tarballs into a real, isolated global prefix.
        run([NPM, "install", "--global", *flags, "--prefix", prefix, *work.glob("*.tgz")], work)
    else:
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
        check_windows_shims(prefix, package_dir, launcher, env)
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
            # Nested global dependencies can exceed MAX_PATH on Windows.
            shutil.rmtree("\\\\?\\" + str(work) if WINDOWS and work.drive.endswith(":") else work)
            break
        except OSError:
            if not WINDOWS or attempt == 4:
                raise
            time.sleep(1)
