import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveNpmTerminal } from "./npm-terminal.ts";
import { npmTerminalEnabled } from "./npm-terminal-env.ts";

// A dedicated, short-lived entry. Only this process can select a route by exit code.
// Never attach, read stdin, or return a shell command. A CLI exit must never cause a retry.
const [node, ...args] = process.argv.slice(2);
if (
	process.platform === "win32" &&
	(process.arch === "x64" || process.arch === "arm64") &&
	npmTerminalEnabled() &&
	!["--terminal-direct", "--terminal-adapter", "--terminal-host"].includes(args[0]) &&
	isAbsolute(node) &&
	realpathSync(node) === realpathSync(process.execPath)
) {
	const target = resolveNpmTerminal(args);
	if (target) {
		const { cli } = target;
		if (!lstatSync(cli).isFile() || realpathSync(cli) !== cli) throw new Error("Invalid installed Volt CLI.");
		process.exitCode = process.arch === "x64" ? 64 : 65;
	}
}
