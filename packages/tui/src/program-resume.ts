/**
 * Program Resume Protocol (OSC 7577, revision 0.6): tells the terminal the
 * command that brings the program back after the terminal restarts.
 * https://www.superlogical.com/rex/docs/build/program-resume
 */

import { createHash } from "node:crypto";

/** The command a terminal reruns to resume the program: its arguments, the first the program, and the directory. */
export interface ProgramResume {
	readonly argv: readonly string[];
	readonly cwd: string;
	/** The terminal's `OSC7577_TOKEN`: it proves the report comes from the program, and is never sent. */
	readonly token: string;
}

/** One report: who owns it and when it was made, and the command, or a clear of the earlier one. */
export type ProgramResumeReport = {
	readonly pid: number;
	/** Seconds since the Unix epoch: a terminal ignores a report more than about a minute away from its clock. */
	readonly time: number;
	readonly token: string;
} & ({ readonly argv: readonly string[]; readonly cwd?: string } | { readonly clear: true });

/** The total length every terminal accepts, the OSC opener and the terminator included. */
const MAX_REPORT_BYTES = 2048;
/** The argument count every terminal accepts. */
const MAX_ARGV_ELEMENTS = 64;

const OSC_OPEN = "\x1b]7577;";
const ST = "\x1b\\";

/** Whether `text` can be reported: well-formed Unicode without a C0 or C1 control character or DEL. */
function reportable(text: string): boolean {
	if (!text.isWellFormed()) return false;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
	}
	return true;
}

function base64(text: string): string {
	return Buffer.from(text, "utf8").toString("base64");
}

function sequence(body: string, token: string): string {
	const mac = createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
	return `${OSC_OPEN}${body}:mac=${mac}${ST}`;
}

/**
 * The OSC 7577 report for `report`, ST-terminated. A command the protocol
 * cannot carry (no arguments, too many, a control character or malformed
 * text in an argument or the directory, a report over 2048 bytes) becomes a
 * clear, so that the terminal does not resume the earlier command in its place.
 */
export function programResumeSequence(report: ProgramResumeReport): string {
	const head = `pid=${report.pid}:time=${report.time}`;
	const clear = sequence(`${head}:clear=1`, report.token);
	if ("clear" in report) return clear;
	const { argv, cwd } = report;
	if (argv.length === 0 || argv.length > MAX_ARGV_ELEMENTS || !argv.every(reportable)) return clear;
	if (cwd !== undefined && !reportable(cwd)) return clear;
	let body = `${head}:argv=${argv.map(base64).join(",")}`;
	if (cwd !== undefined) body += `:cwd=${base64(cwd)}`;
	const written = sequence(body, report.token);
	return written.length > MAX_REPORT_BYTES ? clear : written;
}
