/**
 * Program Status Protocol (OSC 7501, revision 0.4): tells the terminal
 * whether the program is idle, working, blocked on the user, done, or failed.
 * https://control-codes.page/proposals/osc-7501/
 */

/** What blocks the program: approval, a typed answer, or a login or credential. */
export type ProgramStatusBlockedKind = "permission" | "question" | "auth";

/** The root record a program reports; `app` is a stable program name, not a label. */
export type ProgramStatus =
	| { readonly state: "idle" | "working" | "done" | "error"; readonly app?: string }
	| { readonly state: "blocked"; readonly kind: ProgramStatusBlockedKind; readonly app?: string };

const APP_PATTERN = /^[A-Za-z0-9_.+-]{1,32}$/;

/**
 * The OSC 7501 report for `status`, BEL-terminated; `undefined` clears every
 * record. An `app` the protocol does not allow is left out.
 */
export function programStatusSequence(status: ProgramStatus | undefined): string {
	if (status === undefined) return "\x1b]7501;state=clear\x07";
	let body = `state=${status.state}`;
	if (status.state === "blocked") body += `:kind=${status.kind}`;
	if (status.app !== undefined && APP_PATTERN.test(status.app)) body += `:app=${status.app}`;
	return `\x1b]7501;${body}\x07`;
}
