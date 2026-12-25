/** Commands of a test's own in front of the real ones on PATH, each a Node script. */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";

/** Write `command` into `directory`: it runs the ES module `source`. */
export function installNodeCommandShim(directory: string, command: string, source: string): void {
	const fixture = join(directory, `fake-${command}.mjs`);
	writeFileSync(fixture, source);
	if (process.platform === "win32") {
		writeFileSync(
			join(directory, `${command}.cmd`),
			`@echo off\r\n"${process.execPath}" "${fixture}" %*\r\nexit /b %errorlevel%\r\n`,
		);
		return;
	}
	const executable = join(directory, command);
	writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
	chmodSync(executable, 0o755);
}

/**
 * Hold every `git <command>` run from now on for each of `commands`, such as `add`, before it does anything, until
 * released or killed. Call it once in a test: on Windows a second shim could not run the first as its Git.
 */
export function holdGit(...commands: string[]): { held: () => Promise<void>; release: () => void } {
	const directory = mkdtempSync(join(tmpdir(), "volt-held-git-"));
	const reached = join(directory, "reached");
	const gate = join(directory, "gate");
	writeFileSync(gate, "");
	const which = process.platform === "win32" ? "where.exe" : "which";
	const realGit = execFileSync(which, ["git"], { encoding: "utf8" }).split(/\r?\n/u)[0];
	installNodeCommandShim(
		directory,
		"git",
		`import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (${JSON.stringify(commands)}.includes(args.find((arg) => !arg.startsWith("-")))) {
	writeFileSync(${JSON.stringify(reached)}, "");
	while (existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 10));
}
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`,
	);
	const path = process.env.PATH ?? "";
	process.env.PATH = `${directory}${delimiter}${path}`;
	onTestFinished(() => {
		process.env.PATH = path;
		rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
	});
	return {
		held: () => vi.waitFor(() => expect(existsSync(reached)).toBe(true), { timeout: 10_000 }),
		release: () => rmSync(gate, { force: true }),
	};
}
