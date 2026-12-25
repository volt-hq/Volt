import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	lstatSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const packageName = "@hansjm10/volt-coding-agent";
const bin = "dist/core/npm/cli.js";
const bundle = `node_modules/${packageName}/dist/core/npm`;
const batch = bundle.replaceAll("/", "\\");

// Pin npm cmd-shim 7/8 output for this bin. Keep the literal CLI invocation that
// npm's read-cmd-shim uses for ownership checks, upgrades and uninstall. Only a
// separate probe can return 64 (x64), 65 (arm64) or 0 (use the regular bin).
const templates = [
	{
		name: "volt.cmd",
		digest: "461b489c16e213054629d934a7ae33e46999aa76321baac51d14376dbf69711d",
		original: String.raw`SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)`.replaceAll("\n", "\r\n"),
		managed: String.raw`SET "dp0=%~dp0"
EXIT /b
:start
SETLOCAL DisableDelayedExpansion
CALL :find_dp0
SET "_prog=%dp0%node.exe"
IF NOT EXIST "%_prog%" FOR %%I IN (node.exe) DO SET "_prog=%%~$PATH:I"
IF NOT DEFINED _prog EXIT /b 1
IF DEFINED NODE_OPTIONS GOTO direct
IF DEFINED VOLT_STARTUP_BENCHMARK GOTO direct
SET "ERRORLEVEL="
SET "_bundle=%dp0%${batch}"
"%_prog%" "%_bundle%\windows-terminal.js" "%_prog%" %*
IF "%ERRORLEVEL%"=="0" GOTO direct
IF "%ERRORLEVEL%"=="64" GOTO x64
IF "%ERRORLEVEL%"=="65" GOTO arm64
EXIT /b %ERRORLEVEL%
:x64
SET "_arch=x64"
GOTO native
:arm64
SET "_arch=arm64"
:native
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_bundle%\terminal\win32-%_arch%\volt-ui.exe" "%_prog%" "%_bundle%\cli.js" %*
:direct`.replaceAll("\n", "\r\n"),
	},
	{
		name: "volt.ps1",
		digest: "18096829f22d63c8fe250963f1e482f5d27ceba0b3d5bd24cc65dc7947f3c4c9",
		original: '$exe=""',
		managed: `if (!$MyInvocation.ExpectingInput -and !$env:NODE_OPTIONS -and !$env:VOLT_STARTUP_BENCHMARK -and ($PSVersionTable.PSVersion.Major -lt 6 -or $IsWindows)) {
  $node = Join-Path $basedir node.exe
  if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
    $node = (Get-Command node.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
  }
  $bundle = "$basedir/${bundle}"
  $PSNativeCommandUseErrorActionPreference = $false
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Stop"
    & $node "$bundle/windows-terminal.js" $node $args
  } finally {
    $ErrorActionPreference = $previousPreference
  }
  switch ($LASTEXITCODE) {
    0 { $arch = $null }
    64 { $arch = "x64" }
    65 { $arch = "arm64" }
    default { exit $LASTEXITCODE }
  }
  if ($arch) {
    & "$bundle/terminal/win32-$arch/volt-ui.exe" $node "$basedir/${bundle}/cli.js" $args
    exit $LASTEXITCODE
  }
}
$exe=""`,
	},
	{
		name: "volt",
		digest: "b34f4cb846469c1d80adf3ef6eaaf0c9ec25290fa682e904642ad1df3a083b45",
		original: 'if [ -x "$basedir/node" ]; then',
		managed: `if [ -z "$NODE_OPTIONS" ] && [ -z "$VOLT_STARTUP_BENCHMARK" ] && command -v cygpath >/dev/null 2>&1; then
  basedir=$(cygpath -aw "$basedir") || exit 1
  node="$basedir/node.exe"
  if [ ! -x "$node" ]; then node=$(command -v node.exe) || exit 1; fi
  node=$(cygpath -aw "$node") || exit 1
  bundle="$basedir/${bundle}"
  "$node" "$bundle/windows-terminal.js" "$node" "$@"
  route=$?
  case "$route" in
    0) arch="" ;;
    64) arch=x64 ;;
    65) arch=arm64 ;;
    *) exit "$route" ;;
  esac
  if [ -n "$arch" ]; then
    exec "$bundle/terminal/win32-$arch/volt-ui.exe" "$node" "$basedir/${bundle}/cli.js" "$@"
  fi
fi
if [ -x "$basedir/node" ]; then`,
	},
];

function installedFile(path: string): string {
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path) {
		throw new Error(`Expected an unlinked npm file at ${path}`);
	}
	return path;
}

/** A version manager can link the prefix itself. Everything below it must be physical. */
export function windowsNpmSetup(prefix: string): string {
	if (!isAbsolute(prefix)) throw new Error("Expected an absolute global npm prefix.");
	const directory = join(realpathSync(prefix), "node_modules", packageName);
	const manifest = JSON.parse(readFileSync(installedFile(join(directory, "package.json")), "utf8"));
	if (manifest.name !== packageName || manifest.bin?.volt !== bin) throw new Error("Unexpected Volt npm package.");
	installedFile(join(directory, bin));
	installedFile(join(directory, "dist/core/npm/windows-terminal.js"));
	return installedFile(join(directory, "dist/cli/windows-npm-setup.js"));
}

function readShims(prefix: string) {
	return templates.map(({ name, digest, original, managed }) => {
		const path = installedFile(join(prefix, name));
		const current = readFileSync(path, "utf8");
		const stock = current.replace(managed, () => original);
		const enabled = stock.replace(original, () => managed);
		if (
			createHash("sha256").update(stock).digest("hex") !== digest ||
			stock === enabled ||
			(current !== stock && current !== enabled)
		) {
			throw new Error(`Unrecognized npm shim at ${path}`);
		}
		return { path, current, stock, enabled };
	});
}

/** Capture only the exact global install selected by the same npm command as self-update. */
export function managedWindowsPrefix(packageDir: string, globalPackage: string | undefined): string | undefined {
	if (!globalPackage || !isAbsolute(globalPackage)) return;
	try {
		const prefix = realpathSync(dirname(dirname(dirname(globalPackage))));
		if (join(prefix, "node_modules", packageName) !== realpathSync(packageDir)) return;
		windowsNpmSetup(prefix);
		if (readShims(prefix).every((shim) => shim.current === shim.enabled)) return prefix;
	} catch {
		// A custom or unmanaged installation needs no activation after updating.
	}
}

export function setWindowsNpmShims(prefix: string, setup: string, enable: boolean): void {
	if (windowsNpmSetup(prefix) !== realpathSync(setup)) throw new Error("Mismatched global npm installation.");
	const shims = readShims(realpathSync(prefix));
	const active = shims.map((shim) => shim.current === shim.enabled);
	if (active.every((value) => value === enable)) return;
	if (active.some((value) => value === enable)) throw new Error("Inconsistent Volt npm shims.");

	// Stage both directions beside each shim. Each rename replaces a complete file.
	const temporary: string[] = [];
	const replaced: { path: string; backup: string }[] = [];
	try {
		const staged = shims.map(({ path, current, enabled, stock }) => {
			accessSync(path, constants.W_OK);
			const backup = `${path}.${randomUUID()}.original`;
			const next = `${path}.${randomUUID()}.new`;
			writeFileSync(backup, current, { flag: "wx" });
			temporary.push(backup);
			writeFileSync(next, enable ? enabled : stock, { flag: "wx" });
			temporary.push(next);
			return { path, current, next, backup };
		});
		for (const { path, current, next, backup } of staged) {
			if (readFileSync(installedFile(path), "utf8") !== current) throw new Error(`Changed npm shim at ${path}`);
			renameSync(next, path);
			replaced.push({ path, backup });
		}
	} catch (error) {
		const failures: unknown[] = [error];
		for (const { path, backup } of replaced.reverse()) {
			try {
				renameSync(backup, path);
			} catch (failure) {
				// Leave the original beside the shim if the destination was locked during rollback.
				temporary.splice(temporary.indexOf(backup), 1);
				failures.push(failure);
			}
		}
		if (failures.length > 1) throw new AggregateError(failures, "Could not restore all original npm shims.");
		throw error;
	} finally {
		for (const path of temporary) rmSync(path, { force: true });
	}
}
