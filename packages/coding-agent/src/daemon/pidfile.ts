import { readFileSync } from "node:fs";

/** The starter checks this exit code against the pidfile to distinguish a competing launch. */
export const VOLTD_EXIT_STARTUP_CONTENDED = 6;

export interface PidfileContents {
	pid: number;
	version: string;
	startedAtMs: number;
	socketPath: string;
	/** Per-daemon instance token. */
	token: string;
}

export function readPidfile(pidfilePath: string): PidfileContents | undefined {
	try {
		const parsed = JSON.parse(readFileSync(pidfilePath, "utf8")) as Partial<PidfileContents>;
		if (
			typeof parsed.pid !== "number" ||
			typeof parsed.version !== "string" ||
			typeof parsed.startedAtMs !== "number" ||
			typeof parsed.socketPath !== "string" ||
			typeof parsed.token !== "string"
		) {
			return undefined;
		}
		return {
			pid: parsed.pid,
			version: parsed.version,
			startedAtMs: parsed.startedAtMs,
			socketPath: parsed.socketPath,
			token: parsed.token,
		};
	} catch {
		return undefined;
	}
}
