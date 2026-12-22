import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { interactiveLaunch } from "./terminal-route.ts";

/** The bin and its emitted chunks are siblings. Never look up a launcher in the project or PATH. */
export function startNpmTerminal(args: string[]): boolean {
	if (args.length && !interactiveLaunch(args)) return false;
	const directory = dirname(realpathSync(fileURLToPath(import.meta.url)));
	const target = `${process.platform}-${process.arch}`;
	const executable = join(directory, "terminal", target, process.platform === "win32" ? "volt-ui.exe" : "volt-ui");
	if (!existsSync(executable)) return false;
	const digest = readFileSync(`${executable}.sha256`, "utf8").trim();
	if (
		!lstatSync(executable).isFile() ||
		realpathSync(executable) !== executable ||
		createHash("sha256").update(readFileSync(executable)).digest("hex") !== digest
	) {
		throw new Error("Terminal launcher integrity check failed. Reinstall Volt.");
	}
	const params = [process.execPath, join(directory, "cli.js"), ...args];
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
	// Windows shells must wait for the foreground process. Keep the parent out of the UI graph.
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
