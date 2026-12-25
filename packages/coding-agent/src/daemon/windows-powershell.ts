import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";

/** How much of a failed script's stderr its rejection quotes. */
const MAX_QUOTED_STDERR_CHARS = 300;

export interface WindowsPowerShellOptions {
	/** What the script is told, on top of the inherited environment. Never write such a value into the script. */
	env: Record<string, string>;
	/** What the script reads as `$input`: ASCII only, since PowerShell decodes it with the console's code page. */
	input?: string;
	timeoutMs: number;
}

/**
 * The full path of the Windows PowerShell 5.1 that is part of Windows, under `%SystemRoot%`: never looked up on PATH or
 * in the current folder. Throws when `SystemRoot` is not an absolute path.
 */
export function windowsPowerShellPath(): string {
	const systemRoot = process.env.SystemRoot;
	if (systemRoot === undefined || !isAbsolute(systemRoot)) {
		throw new Error("powershell.exe cannot be located: SystemRoot is not an absolute path");
	}
	return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/**
 * What to give Windows PowerShell as its environment: a copy of `environment` without `PSModulePath`. With the value
 * PowerShell 7 sets, which a Volt started from it inherits, 5.1 finds PowerShell 7's modules before its own, and some
 * commands are missing or fail to load; without one, 5.1 uses its own.
 */
export function windowsPowerShellEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(environment).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
}

/**
 * Run a fixed script in the Windows PowerShell 5.1 that is part of Windows, without a window, and resolve with its
 * stdout. A rejection's message is one line that says why, without the script. Write the script with single quotes only:
 * it travels on the command line.
 */
export async function runWindowsPowerShell(script: string, options: WindowsPowerShellOptions): Promise<string> {
	const program = windowsPowerShellPath();
	const env = windowsPowerShellEnvironment({ ...process.env, ...options.env });
	return new Promise((resolve, reject) => {
		const child = execFile(
			program,
			["-NoProfile", "-NonInteractive", "-Command", script],
			{ env, encoding: "utf8", windowsHide: true, timeout: options.timeoutMs, killSignal: "SIGKILL" },
			(error, stdout, stderr) => {
				if (!error) {
					resolve(stdout);
				} else if (error.code === "ENOENT") {
					reject(new Error(`${program} was not found`));
				} else if (typeof error.code === "number") {
					const quoted = stderr.replace(/\s+/g, " ").trim().slice(0, MAX_QUOTED_STDERR_CHARS);
					reject(new Error(`powershell.exe exited with code ${error.code}${quoted === "" ? "" : `: ${quoted}`}`));
				} else if (error.killed) {
					reject(new Error(`powershell.exe did not finish within ${options.timeoutMs / 1000} s`));
				} else {
					reject(new Error(`powershell.exe failed: ${error.code ?? error.signal}`));
				}
			},
		);
		// A PowerShell that is missing or ends early closes its stdin; the callback above says why.
		child.stdin?.on("error", () => {});
		// PowerShell waits for the end of a redirected stdin.
		child.stdin?.end(options.input);
	});
}
