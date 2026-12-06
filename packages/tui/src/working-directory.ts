/**
 * The working directory a program reports to the terminal, which opens a new
 * tab or split in it: OSC 7, a `file://` URL most terminals read (tmux keeps
 * it as the pane's `pane_path`), and OSC 9;9, the native path ConEmu and
 * Windows Terminal read.
 */

import { pathToFileURL } from "node:url";

/** Where the program runs: the host and platform its paths belong to, and the terminal it runs in. */
export interface WorkingDirectoryContext {
	/** A terminal ignores a directory on a host other than its own, such as one reported over SSH. */
	readonly hostname: string;
	readonly platform: NodeJS.Platform;
	readonly env: NodeJS.ProcessEnv;
}

/** A hostname the URL can carry as it is; any other is left out, which names the local host. */
const HOSTNAME_PATTERN = /^[A-Za-z0-9._-]{1,253}$/;

/** Whether `text` contains a C0 or C1 control character or DEL, which would end the sequence early. */
function hasControlCharacter(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	}
	return false;
}

/**
 * Whether the terminal reads OSC 9;9: Windows Terminal and ConEmu, on
 * Windows. Other terminals (iTerm2, for one) show any OSC 9 as a
 * notification, so it goes nowhere else.
 */
export function readsConEmuWorkingDirectory(context: Pick<WorkingDirectoryContext, "platform" | "env">): boolean {
	const { WT_SESSION, ConEmuANSI } = context.env;
	return context.platform === "win32" && (Boolean(WT_SESSION) || ConEmuANSI === "ON");
}

/**
 * The OSC 7 report of `cwd`, BEL-terminated: a `file://` URL naming the host,
 * with the path percent-encoded (spaces, non-ASCII, and URL delimiters
 * included). A UNC path names its own host.
 */
function osc7Sequence(cwd: string, context: WorkingDirectoryContext): string {
	const url = pathToFileURL(cwd, { windows: context.platform === "win32" });
	const host = HOSTNAME_PATTERN.test(context.hostname) ? context.hostname : "";
	// Node on Windows renders the POSIX root as `//`; a path without a host has one leading slash.
	const href = url.host === "" ? `file://${host}${url.pathname.replace(/^\/+/, "/")}` : url.href;
	return `\x1b]7;${href}\x07`;
}

/**
 * The reports of `cwd` the terminal reads: OSC 7, then OSC 9;9 where
 * {@link readsConEmuWorkingDirectory}. A path with a control character gets
 * none (the URL parser drops some of them, which would name another
 * directory); OSC 9;9 carries the path quoted as it is, so a path with a quote gets
 * no OSC 9;9.
 */
export function workingDirectorySequence(cwd: string, context: WorkingDirectoryContext): string {
	if (hasControlCharacter(cwd)) return "";
	let sequence = osc7Sequence(cwd, context);
	if (readsConEmuWorkingDirectory(context) && !cwd.includes('"')) {
		sequence += `\x1b]9;9;"${cwd}"\x07`;
	}
	return sequence;
}
