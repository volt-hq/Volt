import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { interactiveLaunch } from "./terminal-route.ts";

/** The bin and its emitted chunks are siblings. Never look up a launcher in the project or PATH. */
export function resolveNpmTerminal(args: string[]): { executable: string; cli: string } | undefined {
	if (args.length && !interactiveLaunch(args)) return;
	const directory = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const target = `${process.platform}-${process.arch}`;
	const executable = join(directory, "terminal", target, process.platform === "win32" ? "volt-ui.exe" : "volt-ui");
	if (!existsSync(executable)) return;
	const checksum = `${executable}.sha256`;
	if (
		!lstatSync(executable).isFile() ||
		realpathSync(executable) !== executable ||
		!lstatSync(checksum).isFile() ||
		realpathSync(checksum) !== checksum ||
		createHash("sha256").update(readFileSync(executable)).digest("hex") !== readFileSync(checksum, "utf8").trim()
	) {
		throw new Error("Terminal launcher integrity check failed. Reinstall Volt.");
	}
	return { executable, cli: join(directory, "cli.js") };
}

export function startNpmTerminal(args: string[]): boolean {
	const target = resolveNpmTerminal(args);
	if (!target) return false;
	const { executable, cli } = target;
	const params = [process.execPath, cli, ...args];
	if (process.platform !== "win32") {
		if (!process.execve) return false;
		try {
			accessSync(executable, constants.X_OK);
			process.execve(executable, [executable, ...params]);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EACCES") return false;
			throw error;
		}
	}
	// Unmanaged Windows bins still need a foreground parent to keep the shell blocked.
	const child = spawn(executable, params, { stdio: "inherit" });
	const interrupt = () => {};
	process.on("SIGINT", interrupt);
	child.once("error", (error) => {
		console.error("Volt could not start its terminal launcher:", error.message);
		process.exitCode = 1;
	});
	child.once("close", (code) => {
		process.off("SIGINT", interrupt);
		process.exitCode = code ?? 1;
	});
	return true;
}
