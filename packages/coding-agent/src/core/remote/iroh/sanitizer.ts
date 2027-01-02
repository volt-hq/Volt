import { Buffer } from "node:buffer";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const IROH_REMOTE_REDACTED_BASH_OUTPUT_PATH = "[redacted bash output path]";
export const IROH_REMOTE_REDACTED_EXPORT_PATH = "[redacted export path]";
export const IROH_REMOTE_REDACTED_SESSION_FILE = "[redacted session file]";

/** Where the host cut a value: "…", or what JSON text that escapes it has for it, however deep that text is nested. */
export const IROH_REMOTE_CUT_MARK = /\u2026|(?<!\\)\\+u2026/;

// Match exact host-local locator fields; suffix matching would over-redact
// unrelated public IDs.
const OMIT_REMOTE_HOST_LOCAL_FIELDS = new Set([
	"childSessionRef",
	"fullOutputPath",
	"parentSession",
	"parentSessionDirectory",
	"parentSessionGeneration",
	"parentSessionRef",
	"parentStoreId",
	"previousSessionRef",
	"sessionDirectory",
	"sessionFile",
	"sessionGeneration",
	"sessionRef",
	"storeId",
	"targetSessionRef",
]);
const STRICT_REMOTE_PATH_FIELDS = new Set([
	"cwd",
	"exportPath",
	"extensionPath",
	"filePath",
	"outputPath",
	"parentSession",
	"path",
	"sessionPath",
	"traceFile",
]);

export interface IrohRemoteSanitizerOptions {
	remoteWorkspacePath?: string;
	workspacePath: string;
	/** Extra roots (e.g. a worktree's parent checkout) redacted to remoteWorkspacePath. */
	additionalRedactedPaths?: string[];
}

export type IrohRemoteSanitizerValuePreserver = (
	record: Readonly<Record<string, unknown>>,
	key: string,
	value: unknown,
) => boolean;

/**
 * What a sanitizer redacts, as it resolved its options when it was made: the
 * workspace root paths are relative to, every redacted root (each configured
 * root and its real path), and the path that replaces them. Two sanitizers
 * with equal redaction redact every value alike.
 */
export interface IrohRemoteRedaction {
	readonly workspacePath: string;
	readonly roots: readonly string[];
	readonly remoteWorkspacePath: string;
}

/** Path redaction of text and of whole values, field-aware. */
export interface IrohRemoteProjectionSanitizer {
	/** What the sanitizer redacts. */
	readonly redaction: IrohRemoteRedaction;
	sanitizeText(value: string): string;
	sanitizeValue(value: unknown, preserveEntry?: IrohRemoteSanitizerValuePreserver): unknown;
	/** Whether `value` holds a redacted root: whether text redaction would rewrite it. */
	containsRoot(value: string): boolean;
	/**
	 * The length of the longest end of `value` that begins a redacted root
	 * without completing it: text cut there, or still growing, that would
	 * show part of a root. It never begins inside a whole root.
	 */
	rootPrefixSuffix(value: string): number;
	/**
	 * Text redaction of text that holds values the host cut to a bound, each
	 * cut marked (`IROH_REMOTE_CUT_MARK`), anywhere in the text: where a cut
	 * fell may have left the start of a root, which is dropped too. A root left
	 * whole is redacted, also when its own end reads as such a start.
	 */
	sanitizeCutText(value: string): string;
}

/** One way text may name a redacted root. */
interface RootForm {
	/** The name, as `read` reads it. */
	readonly text: string;
	/**
	 * Where it starts: at a `slash` or a `drive` letter, whatever is before it; at the two or more separators of a network
	 * `share`; or at separators a `path` can start with.
	 */
	readonly start: "slash" | "drive" | "share" | "path";
	/** The drive or share the name leaves out: the process has to run there. */
	readonly on?: string;
}

interface IrohRemoteOutboundSanitizerContext {
	readonly input: "sdk" | "raw" | "projected";
	remoteWorkspacePath: string;
	workspacePath: string;
	/** Every redacted root in NFC, the longest first. */
	roots: readonly string[];
	/** Every way text may name a root that has folder names. One without, `/` or `D:\`, is found in path fields only. */
	forms: readonly RootForm[];
	/** Those of them that name the workspace. */
	workspaceForms: readonly RootForm[];
}

/** A part of a text. */
interface Span {
	start: number;
	end: number;
}

/**
 * The field-aware path sanitizer the remote profile's redaction runs on every frame. "Outbound path handling" in
 * `docs/iroh-remote-protocol.md` says what is replaced and which spellings are not found.
 */
export function createIrohRemoteProjectionSanitizer(
	options: IrohRemoteSanitizerOptions,
): IrohRemoteProjectionSanitizer {
	return createSanitizer(resolveRedaction(options), "sdk");
}

// This noncharacter stands for the first slash, not an extra character: content and work_output page the
// projected text by Unicode scalar offset. Restoring the slash can only shrink the UTF-8 representation.
export const REMOTE_SLASH = "\uFDD0";

/** Only a prior projection may supply marked slashes. Drop literal marks before matching or bounding raw text. */
export function remoteInputText(value: string): string {
	return value.replaceAll(REMOTE_SLASH, "");
}

export function remoteWireText(value: string): string {
	return value.replaceAll(REMOTE_SLASH, "/");
}

/** Internal to remote streams. Unlike the SDK sanitizer, its output may be redacted again before it is sent. */
export function createStreamSanitizer(
	options: IrohRemoteSanitizerOptions | IrohRemoteRedaction,
	input: "raw" | "projected" = "raw",
) {
	return createSanitizer("roots" in options ? options : resolveRedaction(options), input);
}

function createSanitizer(redaction: IrohRemoteRedaction, input: IrohRemoteOutboundSanitizerContext["input"]) {
	const context = createSanitizerContext(redaction, input);
	// Only a remote path that can itself name a host root needs distinguishing. Check both directions:
	// /workspace/foo can be a host path under /workspace, or /workspace can be the parent of /workspace/app.
	if (input !== "sdk") {
		const remote = read(redaction.remoteWorkspacePath).text;
		if (
			context.roots.some((root) => resolve(root, "..") === root) ||
			context.forms.some(({ text }) => text.startsWith(remote) || remote.startsWith(text))
		) {
			context.remoteWorkspacePath = REMOTE_SLASH + redaction.remoteWorkspacePath.slice(1);
		}
	}
	return {
		redaction,
		sanitizeText: (value) => sanitizeRemoteText(inputText(value, context), context),
		sanitizeValue: (value: unknown, preserveEntry?: IrohRemoteSanitizerValuePreserver, finish?: FinishText) =>
			sanitizeValue(value, context, undefined, preserveEntry, finish),
		containsRoot: (value) => containsRoot(value, context),
		rootPrefixSuffix: (value) => rootPrefixSuffix(value, context),
		sanitizeCutText: (value) => sanitizeCutText(inputText(value, context), context),
	} satisfies IrohRemoteProjectionSanitizer;
}

function resolveRedaction(options: IrohRemoteSanitizerOptions): IrohRemoteRedaction {
	const workspacePath = resolve(options.workspacePath);
	// Additional roots (worktree parent checkout, worktrees root) fold into the
	// same pattern list: every occurrence maps to remoteWorkspacePath.
	const configuredRoots = [workspacePath, ...(options.additionalRedactedPaths ?? []).map((value) => resolve(value))];
	// A root reached through a symlink also appears as its real path, in file system errors for one.
	const roots = [...new Set(configuredRoots.flatMap((root) => [root, realRoot(root)]))];
	return { workspacePath, roots, remoteWorkspacePath: options.remoteWorkspacePath ?? "/workspace" };
}

function createSanitizerContext(
	redaction: IrohRemoteRedaction,
	input: IrohRemoteOutboundSanitizerContext["input"],
): IrohRemoteOutboundSanitizerContext {
	// Compare in a Unicode-normalization-insensitive way: macOS surfaces on-disk paths in NFD while a configured root may
	// be NFC (or vice versa), and a byte-exact compare would let a differently-composed form of an in-workspace path
	// bypass redaction and leak the real host path.
	const roots = [...new Set(redaction.roots.map((root) => root.normalize("NFC")))];
	return {
		input,
		remoteWorkspacePath: redaction.remoteWorkspacePath,
		workspacePath: redaction.workspacePath.normalize("NFC"),
		// The longest first in NFC: decomposed letters may make a root longer than another below it.
		roots: roots.sort((left, right) => right.length - left.length),
		forms: roots.flatMap(formsOf),
		workspaceForms: formsOf(redaction.workspacePath),
	};
}

/** Every way text may name `root`; none for a root without folder names. */
function formsOf(root: string): RootForm[] {
	if (sep === "/") {
		const text = read(root).text;
		return text === "/" ? [] : [{ text, start: text.includes("/", 1) ? "slash" : "path" }];
	}
	const on = root.match(/^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i)?.[0] ?? "";
	const names = root.slice(on.length).replace(/\\$/, "");
	const forms: RootForm[] = [];
	if (on.startsWith("\\")) {
		forms.push({ text: on + names, start: "share" });
	} else if (names !== "") {
		forms.push({ text: on + names, start: "drive" });
		// As Git Bash, WSL and Cygwin name a drive.
		for (const mount of ["\\", "\\mnt\\", "\\cygdrive\\"]) forms.push({ text: mount + on[0] + names, start: "path" });
	}
	if (names !== "") forms.push({ text: names, start: "path", on: on.toLowerCase() });
	// A backslash before a bracket, for one, reads as a separator or as a shell's: the root is known both ways.
	return forms.flatMap((form) =>
		[...new Set([form.text, form.text.replaceAll("\\", "/")].map((path) => read(path).text))]
			.filter((text) => form.start === "drive" || text.startsWith("/"))
			.map((text) => ({ ...form, text })),
	);
}

function realRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return root;
	}
}

function inputText(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	return context.input === "raw" ? remoteInputText(value) : value;
}

function containsRoot(value: string, context: IrohRemoteOutboundSanitizerContext): boolean {
	const text = inputText(value, context);
	return sanitizeRemoteText(text, context) !== text;
}

function rootPrefixSuffix(value: string, context: IrohRemoteOutboundSanitizerContext): number {
	if (sep === "/" && !MAY_HOLD_PATH.test(value)) return 0;
	let longest = 0;
	let whole: Span[] | undefined;
	const forms = formsHere(context.forms);
	for (const { reading, text, at } of searches(value, { growing: true })) {
		for (const form of forms) {
			for (let length = Math.min(form.text.length - 1, text.length); length > 0; length--) {
				if (!text.endsWith(form.text.slice(0, length))) continue;
				const index = at(text.length - length);
				const from = startOf(form, reading, index);
				if (from === undefined || value.length - from <= longest) continue;
				// JSON would not parse without the letter of an escape.
				if (form.start === "drive" && endsEscape(reading, index)) continue;
				whole ??= rootSpans(value, context.forms);
				const root = whole.find(({ start, end }) => start <= from && from < end);
				// `/home/bob/home` ends as it begins. `/repo/.agent` may go on from a whole root to a longer one.
				const goesOn = root?.start === from && reading.ends[at(text.length - 1)] > root.end;
				longest = Math.max(longest, value.length - (root === undefined || goesOn ? from : root.end));
			}
		}
	}
	return longest;
}

function sanitizeCutText(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	let sanitized = "";
	let from = 0;
	for (const { index, 0: mark } of value.matchAll(new RegExp(IROH_REMOTE_CUT_MARK, "g"))) {
		const slashes = mark.lastIndexOf("\\") + 1;
		const end = index + slashes - escapeLength(slashes);
		const kept = value.slice(from, end);
		sanitized += sanitizeRemoteText(kept.slice(0, kept.length - rootPrefixSuffix(kept, context)), context);
		from = index + mark.length;
		sanitized += value.slice(end, from);
	}
	return sanitized + sanitizeRemoteText(value.slice(from), context);
}

/** The last step at the send, after any cut-aware redaction but before keys are disambiguated or sizes measured. */
type FinishText = (text: string, field?: string) => string;

function sanitizeValue(
	value: unknown,
	context: IrohRemoteOutboundSanitizerContext,
	fieldName: string | undefined,
	preserveEntry?: IrohRemoteSanitizerValuePreserver,
	finish?: FinishText,
): unknown {
	if (typeof value === "string") {
		const source = inputText(value, context);
		// A label or description the host cut: where it was cut may have left the start of a root.
		const text =
			fieldName === "label" || fieldName === "description"
				? sanitizeCutText(source, context)
				: shouldTreatAsPathField(fieldName)
					? sanitizePathField(source, context)
					: sanitizeRemoteText(source, context);
		return finish ? finish(text, fieldName) : text;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => sanitizeValue(entry, context, fieldName, preserveEntry, finish));
	}
	if (!isRecord(value)) {
		return value;
	}

	const sanitized: Record<string, unknown> = Object.create(null);
	for (const [name, entry] of Object.entries(value)) {
		const key = inputText(name, context);
		if (OMIT_REMOTE_HOST_LOCAL_FIELDS.has(key)) {
			continue;
		}
		let sanitizedEntry: unknown;
		if (preserveEntry?.(value, key, entry) === true) {
			sanitizedEntry = entry;
		} else if (shouldPreserveOpaqueStringEntry(value, key, entry, context)) {
			// Unlike an echoed client identifier, an opaque id may hold a path the projection replaced.
			const opaque = inputText(entry, context);
			sanitizedEntry = finish ? remoteWireText(opaque) : opaque;
		} else {
			sanitizedEntry = sanitizeValue(entry, context, key, preserveEntry, finish);
		}
		if (sanitizedEntry !== undefined) {
			const mapped = sanitizeRemoteText(key, context);
			sanitized[getUniqueObjectKey(sanitized, finish ? remoteWireText(mapped) : mapped)] = sanitizedEntry;
		}
	}
	return sanitized;
}

function shouldPreserveOpaqueStringEntry(
	record: Record<string, unknown>,
	key: string,
	value: unknown,
	context: IrohRemoteOutboundSanitizerContext,
): value is string {
	if (typeof value !== "string") {
		return false;
	}
	return (
		// An id is opaque unless it names a root.
		(key === "id" && !containsRoot(value, context)) ||
		(key === "data" && isImageContentRecord(record)) ||
		(key === "textSignature" && isTypedContentRecord(record, "text")) ||
		(key === "thinkingSignature" && isTypedContentRecord(record, "thinking")) ||
		(key === "thoughtSignature" && isTypedContentRecord(record, "toolCall"))
	);
}

function isImageContentRecord(record: Record<string, unknown>): boolean {
	return record.type === "image" && typeof record.mimeType === "string" && record.mimeType.startsWith("image/");
}

function isTypedContentRecord(record: Record<string, unknown>, type: string): boolean {
	return record.type === type;
}

function shouldTreatAsPathField(fieldName: string | undefined): boolean {
	if (!fieldName) {
		return false;
	}
	if (STRICT_REMOTE_PATH_FIELDS.has(fieldName)) {
		return true;
	}
	return fieldName.endsWith("Dir") || fieldName.endsWith("File") || fieldName.endsWith("Path");
}

/** The start of a path after the first character of a field: the field holds more than one, or text around one. */
const FURTHER_PATH =
	/(?:[\s([{<>=,;|`"']|(?<!^(?:[a-z]|file)):)(?:[\\/]|[a-z]:[\\/]|~[^\s\\/"'`()[\]{}<>,:;|]*[\\/]|file:|\.{1,2}[\\/])/i;

function sanitizePathField(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	if (value.startsWith(REMOTE_SLASH) && isRemoteWorkspacePath(value, context)) {
		// A marked first path says nothing about a second one in the same field.
		return FURTHER_PATH.test(value) ? sanitizeRemoteText(value, context) : value;
	}
	if (FURTHER_PATH.test(value)) return sanitizeRemoteText(value, context);
	const path = hostPath(value, context);
	const belowWorkspace = normalizeWorkspacePath(path, [context.workspacePath], context);
	if (belowWorkspace) return belowWorkspace;
	// `/workspace/../srv/repo` is no remote path: it climbs out of the remote workspace, and may reach a root.
	if (isRemoteWorkspacePath(value, context) && normalizeWorkspacePath(value, [context.remoteWorkspacePath], context)) {
		return value;
	}
	const otherRoots = context.roots.filter((root) => root !== context.workspacePath);
	return (
		hostFilePlaceholder(value) ??
		normalizeWorkspacePath(path, otherRoots, context) ??
		sanitizeRemoteText(value, context)
	);
}

/**
 * `value` as a path of the host. On Windows, Git Bash, WSL and Cygwin write `C:\x` as `/c/x`, `/mnt/c/x` or
 * `/cygdrive/c/x`: these name a folder `c` only where no root is on that drive.
 */
function hostPath(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	const [mount, drive] = value.match(/^[\\/](?:(?:mnt|cygdrive)[\\/])?([a-z])(?=[\\/]|$)/i) ?? [];
	if (mount === undefined || sep === "/") return value;
	const path = `${drive}:\\${value.slice(mount.length)}`;
	return normalizeWorkspacePath(path, context.roots, context) === undefined ? value : path;
}

/** `value` with every root and every host file's path replaced. What is around them stays as it was written. */
function sanitizeRemoteText(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	if (!MAY_HOLD_PATH.test(value)) return value;
	const roots = rootSpans(value, context.forms).map((span) => ({ ...span, text: context.remoteWorkspacePath }));
	const replaced = [...hostFiles(value, context), ...roots].sort((left, right) => left.start - right.start);
	let sanitized = "";
	let copied = 0;
	let previousRoot: string | undefined;
	for (const { start, end, text } of replaced) {
		// A host file's path holds the roots in it. A root that quotes split may reach into one: both go.
		if (end <= copied) continue;
		// A hierarchy repeated directly below its own absolute root is part of the file name. Protect its
		// slash too, but not an independent path after a file name or a match inside a relative reference.
		const root = text === context.remoteWorkspacePath && value[start] === "/" ? value.slice(start, end) : undefined;
		if (root !== undefined && start === copied && root === previousRoot) {
			sanitized += context.input === "sdk" ? root : REMOTE_SLASH + root.slice(1);
		} else {
			sanitized += value.slice(copied, start) + text;
			previousRoot =
				start === 0 || BEFORE_PATH.test(value[start - 1]) || /["']/.test(value[start - 1]) ? root : undefined;
		}
		copied = end;
	}
	return sanitized + value.slice(copied);
}

function getUniqueObjectKey(target: Record<string, unknown>, key: string): string {
	if (!Object.hasOwn(target, key)) {
		return key;
	}
	let index = 2;
	while (Object.hasOwn(target, `${key} (${index})`)) {
		index++;
	}
	return `${key} (${index})`;
}

/** The path `value` below the first of `roots` that holds it, as the remote path it stands for, with forward slashes. */
function normalizeWorkspacePath(
	value: string,
	roots: readonly string[],
	context: IrohRemoteOutboundSanitizerContext,
): string | undefined {
	// An escaped share path resolves to no share: it would be read against the drive or share the process runs in.
	if (roots.length === 0 || !isAbsolute(value) || /^\\{4}[^\\]+\\\\[^\\]/.test(value)) return undefined;
	const candidatePath = resolve(value).normalize("NFC");
	for (const root of roots) {
		const relativePath = relative(root.normalize("NFC"), candidatePath);
		if (relativePath === "") return context.remoteWorkspacePath;
		const isBelow = relativePath.split(sep, 1)[0] !== ".." && !isAbsolute(relativePath);
		if (isBelow) return `${context.remoteWorkspacePath}/${relativePath.replaceAll(sep, "/")}`;
	}
	return undefined;
}

function isRemoteWorkspacePath(value: string, context: IrohRemoteOutboundSanitizerContext): boolean {
	// Text of a Windows host that was redacted before has a backslash after it.
	const next = value[context.remoteWorkspacePath.length];
	return value.startsWith(context.remoteWorkspacePath) && (next === undefined || next === "/" || next === sep);
}

/** What stands for the path of a file the host keeps for itself. */
function hostFilePlaceholder(value: string): string | undefined {
	if (/(?:^|[/\\])volt-bash-[A-Za-z0-9_-]+\.log$/.test(value)) return IROH_REMOTE_REDACTED_BASH_OUTPUT_PATH;
	if (/(?:^|[/\\])Volt-session-[^/\\]+\.html$/.test(value)) return IROH_REMOTE_REDACTED_EXPORT_PATH;
	const isSession = value.endsWith(".jsonl") && /[/\\]sessions[/\\](?!\.jsonl$)/.test(value);
	return isSession ? IROH_REMOTE_REDACTED_SESSION_FILE : undefined;
}

/** Where a host file's path may start in text, a drive with its `/`, which starts no other, and what may follow it. */
const PATH_START = [
	String.raw`(?<![^\s"'\x60([{<>=,:;|])(?:[Ff][Ii][Ll][Ee]:\/\/(?:[\w.-]*\/[A-Za-z]:\/)?|[A-Za-z]:(?=[/\\])\/?`,
	// A home folder, or a share, plain or in JSON.
	String.raw`~[^\s\\/"'\x60()[\]{}<>,:;|]*(?=[/\\]|$)|\\\\(?=[^\\]+\\[^\\])|\\{4}(?=[^\\]+\\\\[^\\])`,
	String.raw`(?!(?<=:)\/\/)\/)(?![ \t])`,
].join("|");
const PATH_END = String.raw`(?=[),.;:!?}\]]*(?:$|[ \t\r\n"'\x60<>|]|\\"|[:;,]${PATH_START}))`;
/**
 * What `hostFiles` goes by: where a path starts, the name of a host file at the end of its path, and what ends a path
 * without one. That is a whole URL, a line break, a quote, a bracket, a pipe or `&&`, and also a space, unless the name
 * before it has no dot and ends in no punctuation: a folder's name may hold spaces.
 */
const HOST_FILE_PARTS = new RegExp(
	[
		`(?<path>${PATH_START})`,
		String.raw`(?<file>(?:(?<=[/\\])volt-bash-[A-Za-z0-9_-]+\.log|\.jsonl`,
		String.raw`(?<=[/\\])Volt-session-[^/\\\r\n"\x60<>|.]*(?:\.[^/\\\s"\x60<>|.]*)*\.html)${PATH_END})`,
		String.raw`(?<![^\s"'<>|])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]*`,
		String.raw`[\r\n"\x60<>|]|&&|(?:[),;:!?}\]/\\]|\.[^\s/\\.]*)[ \t]`,
	].join("|"),
	"g",
);

/** The paths in `value` of files the host keeps for itself, outside the workspace, and what stands for each. */
function hostFiles(value: string, context: IrohRemoteOutboundSanitizerContext): Array<Span & { text: string }> {
	const files: Array<Span & { text: string }> = [];
	/** Where the workspace's root starts and ends in `value`. */
	let edges: Set<number> | undefined;
	// A path ends with its line: only the lines that name such a file are gone through.
	for (const { index: line, 0: text } of value.matchAll(/^.*?(?:volt-bash-|\.jsonl|Volt-session-).*/gm)) {
		let start = -1;
		for (const { index, 0: part, groups } of text.matchAll(HOST_FILE_PARTS)) {
			const end = line + index + part.length;
			const path = start < 0 || groups?.file === undefined ? "" : value.slice(start, end);
			const placeholder = hostFilePlaceholder(path);
			if (placeholder !== undefined && !isRemoteWorkspacePath(path, context)) {
				edges ??= new Set(rootSpans(value, context.workspaceForms, true).flatMap((root) => [root.start, root.end]));
				// The root starts at the last slash of `//home`, at `D` in JSON's `\nD:/repo`, and ends before `"/sessions`.
				const slashes = path.match(/^\/*(?=\/)/)?.[0].length ?? 0;
				const before = value.slice(Math.max(0, start - 8), start).match(/\\*["']$|[a-z]:$/i)?.[0].length ?? 0;
				const inWorkspace =
					context.workspaceForms.length === 0
						? normalizeWorkspacePath(hostPath(path, context), [context.workspacePath], context) !== undefined
						: edges.has(start) || edges.has(start + slashes) || edges.has(start - before);
				if (!inWorkspace) files.push({ start, end, text: placeholder });
			}
			start = groups?.path === undefined ? -1 : line + index;
		}
	}
	return files;
}

/**
 * Where the roots that `forms` name are in `value`, those that overlap as one. With `resolved`, only those that a path
 * goes on below: none that a later `..` leaves again, and not `/repo` in `/repo.old`.
 */
function rootSpans(value: string, forms: readonly RootForm[], resolved = false): Span[] {
	const found: Array<Span & { name: { end: number } }> = [];
	const here = formsHere(forms);
	for (const { reading, text, at } of searches(value, { resolved })) {
		for (const form of here) {
			const name = { end: 0 };
			for (let first = text.indexOf(form.text); first !== -1; first = text.indexOf(form.text, first + 1)) {
				const start = startOf(form, reading, at(first));
				const last = at(first + form.text.length - 1);
				// `cafe` is not in `café`: the letter ends with its marks.
				if (start === undefined || reading.starts[last + 1] === reading.starts[last]) continue;
				if (resolved && text.charAt(first + form.text.length) !== "/") continue;
				found.push({ start, end: reading.ends[last], name });
			}
		}
	}
	// A root ends where no name character follows: `/root-old` is another directory, `/root|x` is the root. Another root
	// may also follow directly, as in `D:\repoD:\repo\f`: from the last to the first, each knows whether one does.
	const starts = new Set<number>();
	const whole = found
		.sort((left, right) => right.start - left.start)
		.filter(({ start, end }) => (!/[\w-]/.test(value.charAt(end)) || starts.has(end)) && starts.add(start));
	const roots: Span[] = [];
	for (const { start, end, name } of whole.reverse()) {
		// A name is found again only after itself: `/home/bob/home/bob/home` starts with `/home/bob/home`.
		if (start < name.end) continue;
		name.end = end;
		const last = roots.at(-1);
		if (last === undefined || start >= last.end) roots.push({ start, end });
		else last.end = Math.max(last.end, end);
	}
	return roots;
}

/** Those of `forms` that name their root where the process runs. */
function formsHere(forms: readonly RootForm[]): readonly RootForm[] {
	const drive = sep === "/" ? undefined : resolve("/").replace(/\\$/, "").toLowerCase();
	return forms.filter(({ on }) => on === undefined || on === drive);
}

/** Where a root that `form` names starts in the original, when its first character is at `index`; none if it cannot. */
function startOf(form: RootForm, reading: Reading, index: number): number | undefined {
	const { value, text, starts, ends } = reading;
	if (form.start === "slash") return starts[index];
	// `\u00ed:/repo` is a letter and a colon in JSON.
	const inCode = endsEscape(reading, index) && value.charAt(starts[index] - 1) !== "\\";
	if (form.start === "drive") return inCode ? undefined : starts[index];
	const run = separatorsAt(reading, index);
	const start = ends[index] - run.length;
	// The backslash of `\"`: the quote before it would go too.
	if (run.endsWith("\\") && /["']/.test(value.charAt(ends[index]))) return undefined;
	// The second separator of a share may be cut off.
	if (form.start === "share") return run.length > 1 || index === text.length - 1 ? start : undefined;
	// `https://repo` names a host. In `r"/c/repo"` a quote opens after a letter.
	const isHost = /^:(?:\\*\/){2}$/.test(value.slice(start - 1, ends[index]));
	if (isHost || !(startsPath(reading, index) || /["']/.test(value.charAt(start - 1)))) return undefined;
	// POSIX paths start at the last slash of a run, so file:///app keeps the two slashes of its scheme.
	return sep === "/" ? starts[index] : start;
}

/** The separators that the one at `index` stands for, as they are written. Those before a quote are not part of it. */
function separatorsAt({ value, ends }: Reading, index: number): string {
	const written = value.slice(ends[index - 1] ?? 0, ends[index]);
	return written.slice(Math.max(written.lastIndexOf('"'), written.lastIndexOf("'")) + 1);
}

/** What a path may start after, beside a quote, which a reading leaves out. */
const BEFORE_PATH = /[\s([{<>=,:;|`]/;

/** Whether a path that names no drive can start at the separator at `index`. */
function startsPath(reading: Reading, index: number): boolean {
	const { text } = reading;
	const before = text.charAt(index - 1);
	// `D:/repo` is on that drive, `error:/repo` on none.
	if (sep === "\\" && before === ":" && /[a-z]/.test(text.charAt(index - 2))) {
		return /[a-z]/.test(text.charAt(index - 3)) && !endsEscape(reading, index - 3);
	}
	return index === 0 || BEFORE_PATH.test(before) || endsEscape(reading, index - 1);
}

/** Whether the letter at `index` ends an escape such as `\n` that is read as a folder's name, on Windows. */
function endsEscape({ value, starts, ends }: Reading, index: number): boolean {
	const end = ends[index];
	return end - starts[index] === 1 && /\\(?:[bfnrt]|u[0-9a-fA-F]{4})$/.test(value.slice(Math.max(0, end - 6), end));
}

/** The characters of a reading that a root is looked for in. */
interface Search {
	readonly reading: Reading;
	readonly text: string;
	/** Where a character of `text` is in the reading. */
	readonly at: (index: number) => number;
}

/**
 * What to look for roots in: `value` read each way there is, as it is and without its `.` and `..`, or with `resolved`
 * only without. Of `growing` text, the end that may still be read otherwise is left out.
 */
function searches(value: string, { growing = false, resolved = false }): Search[] {
	const first = read(value);
	return (first.ambiguous ? [first, read(value, true)] : [first]).flatMap((reading) => {
		let length = growing ? reading.settled : reading.text.length;
		// The last letter may still get marks, and those it has may change places.
		while (growing && length > 1 && reading.starts[length - 1] === reading.starts[length - 2]) length--;
		const search = { reading, text: reading.text.slice(0, length), at: (index: number) => index };
		const without = withoutDots(reading, search.text);
		if (without === undefined) return [search];
		return resolved ? [without] : [search, without];
	});
}

/**
 * `text`, the start of what `reading` has, without every `.` and every folder that a `..` leaves again; none if it has
 * no such name. The separator before what is taken out stays, so that a root found across it covers it.
 */
function withoutDots(reading: Reading, text: string): Search | undefined {
	if (!/\/\.{1,2}(?:\/|$)/.test(text)) return undefined;
	const indexes = new Uint32Array(text.length);
	let kept = 0;
	/** The names a `..` can leave, and how much was kept before each. It climbs above no drive or share. */
	let names: Array<{ from: number; to: number; before: number }> = [];
	/** How many names of a share are still to come. */
	let share = 0;
	for (let from = 0, to = 0; from <= text.length; from = to + 1) {
		to = text.indexOf("/", from);
		if (to === -1) to = text.length;
		const dots = from > 0 && to - from <= 2 ? text.slice(from, to) : "";
		if (dots === ".") continue;
		const above = names.at(-1);
		if (dots === ".." && (above === undefined || !mayHoldPath(reading, above.from, above.to))) {
			kept = above?.before ?? kept;
			names.pop();
			continue;
		}
		if (share > 0) share--;
		else names.push({ from, to, before: kept });
		for (let index = from; index <= to && index < text.length; index++) indexes[kept++] = index;
		const onShare = sep === "\\" && startsPath(reading, to) && startsShare(reading, to);
		if (to === 0 || onShare || BEFORE_PATH.test(text[to - 1])) {
			names = [];
			share = onShare ? 2 : 0;
		}
	}
	const units = new Uint16Array(kept);
	for (let index = 0; index < kept; index++) units[index] = text.charCodeAt(indexes[index]);
	return { reading, text: textOf(units, kept), at: (index) => indexes[index] };
}

/** Whether the path that starts at `index` is on a share: it starts with more separators than are after its first name. */
function startsShare(reading: Reading, index: number): boolean {
	const next = reading.text.indexOf("/", index + 1);
	if (next === -1) return false;
	// JSON may write a `/` as `\/`. How many there are of the other separator tells nothing.
	const [first, second] = [index, next].map((at) => separatorsAt(reading, at).replace(/(?<!\\)\\+\//g, "/"));
	return first.length > second.length && first.at(-1) === second.at(-1);
}

/** Whether another path may start in a name, which no `..` leaves then: `modules ..`, `a && b`, or a `..` that stayed. */
function mayHoldPath(reading: Reading, from: number, to: number): boolean {
	const { text, starts, ends } = reading;
	const name = text.slice(from, to);
	if (/[\r\n]|&&|[|;] |(?:^|[\s([{<>=,:;|`])\.{1,2}$/.test(name)) return true;
	// The `n..` of `a\n../b` on Windows, where `\n` is also a folder.
	if (/^(?:[bfnrt]|u[0-9a-f]{4})\.{1,2}$/.test(name) && endsEscape(reading, from + name.indexOf(".") - 1)) return true;
	for (let index = from + 1; index < to; index++) {
		// Something was left out here: a quote.
		if (starts[index] > ends[index - 1] && /[\s,:;=]/.test(text.slice(index - 1, index + 1))) return true;
	}
	return false;
}

/** What `value` means, however a shell, JSON or a URL spells it, and where in it each character is. */
interface Reading {
	readonly value: string;
	/** Its characters: a run of separators as one `/`, letters decomposed, and on Windows in lower case, `ς` as `σ`. */
	readonly text: string;
	/** Where each starts in `value`: all of a letter and its marks at one place, a run of separators at its last `/`. */
	readonly starts: Uint32Array;
	readonly ends: Uint32Array;
	/** How many of the characters come before an escape at the end of `value` that is not complete. */
	readonly settled: number;
	/** Whether a backslash may also be a separator, on Windows: `read` with `separators` gives that reading. */
	readonly ambiguous: boolean;
}

const SLASH = 0x2f;
const BACKSLASH = 0x5c;
const PERCENT = 0x25;
/** What the ASCII characters that spell nothing else are read as, on Windows in lower case; 0 for the others. */
const PLAIN = Uint8Array.from({ length: 0x80 }, (_, code) => (/[\\/%"']/.test(String.fromCharCode(code)) ? 0 : code));
const PLAIN_ON_WINDOWS = PLAIN.map((code) => (code >= 0x41 && code <= 0x5a ? code + 0x20 : code));
/** Text without any of these names no path. */
const MAY_HOLD_PATH = /[\\/%]/;
/** What a shell needs a backslash before. */
const SHELL_SPECIAL = /[ !-$&-,:-@[\]^`{-~]/;
/** What belongs to the letter before it: a mark, a later letter of a Korean syllable, or half of a character. */
const MARK = /[\p{M}\u1160-\u11ff\udc00-\udfff]/u;
const CONTROLS: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** A character as URLs write its bytes, and one that is not complete. A `%` may be written `%25` itself, so `%2520`. */
const HEX = "[0-9a-f]";
const NEXT = `(?:%(?:25)*[89ab]${HEX})`;
const URL_CHARACTER = new RegExp(`%(?:25)*(?:[0-7]${HEX}|[cd]${HEX}${NEXT}|e${HEX}${NEXT}{2}|f[0-7]${NEXT}{3})`, "iy");
const PARTIAL_URL_CHARACTER = new RegExp(`%(?:25)*(?:${HEX}?|[c-f]${HEX}${NEXT}{0,2}(?:%(?:25)*[89ab]?)?)$`, "iy");

/**
 * Reads `value` once, from start to end. On Windows a backslash before a quote, a `u` with four digits or a character a
 * shell escapes is an escape, or like every other a separator with `separators`.
 */
function read(value: string, separators = false): Reading {
	const windows = sep === "\\";
	const plain = windows ? PLAIN_ON_WINDOWS : PLAIN;
	// A letter has up to three marks when it is decomposed.
	let size = value.length;
	for (let index = 0; index < value.length; index++) if (value.charCodeAt(index) > 0x7f) size += 3;
	const units = new Uint16Array(size);
	const starts = new Uint32Array(size);
	const ends = new Uint32Array(size);
	let count = 0;
	let settled: number | undefined;
	let ambiguous = false;
	/** The last letter with its marks so far, unless it is an ASCII letter without any. */
	let letter = "";
	let letterStart = 0;
	let letterEnd = 0;

	const add = (code: number, start: number, end: number): void => {
		units[count] = code;
		starts[count] = start;
		ends[count++] = end;
	};
	const endLetter = (): void => {
		if (letter === "") return;
		const decomposed = (windows ? letter.toLowerCase().replace("ς", "σ") : letter).normalize("NFD");
		for (let index = 0; index < decomposed.length; index++) add(decomposed.charCodeAt(index), letterStart, letterEnd);
		letter = "";
	};
	const settle = (): void => {
		endLetter();
		settled ??= count;
	};
	const character = (code: number, start: number, end: number): void => {
		if (code < 0x80) {
			// Quotes are left out.
			if (code === 0x22 || code === 0x27) return;
			endLetter();
			const isSeparator = code === SLASH || (windows && code === BACKSLASH);
			if (isSeparator && count > 0 && units[count - 1] === SLASH) count--;
			add(isSeparator ? SLASH : plain[code] || code, start, end);
			return;
		}
		// Of very many marks, few are put in order together: that takes the square of their number.
		const isMark = code >= 0x300 && letter.length < 32 && MARK.test(String.fromCharCode(code));
		if (!isMark) endLetter();
		if (letter === "") {
			letterStart = start;
			if (isMark && count > 0 && units[count - 1] !== SLASH) {
				letter = String.fromCharCode(units[--count]);
				letterStart = starts[count];
			}
		}
		letter += String.fromCharCode(code);
		letterEnd = end;
	};
	/** Reads the backslashes at `at`, with what they escape, and returns where what follows starts. */
	const backslashes = (at: number): number => {
		let end = at + 1;
		while (value.charCodeAt(end) === BACKSLASH) end++;
		const next = value.charAt(end);
		const isUnicode = !separators && /^u[0-9a-f]{4}$/i.test(value.slice(end, end + 5));
		const isEscape = !separators && (isUnicode || SHELL_SPECIAL.test(next));
		const isPartial = !separators && /^(?:u[0-9a-f]{0,3})?$/i.test(value.slice(end, end + 5));
		if (isEscape || isPartial) ambiguous = windows;
		if (isPartial) settle();
		let code = BACKSLASH;
		let start = at;
		if (next === "/") {
			code = SLASH;
			end++;
		} else if (!windows || isEscape) {
			if (next === "") return end;
			if (isUnicode) {
				// `Users\\\u00c9ric` in JSON: the first two are the text's.
				start = end - escapeLength(end - at);
				if (start > at) character(BACKSLASH, at, start);
				code = Number.parseInt(value.slice(end + 1, end + 5), 16);
				end += 5;
			} else if (isEscape || next in CONTROLS) {
				code = (CONTROLS[next] ?? next).charCodeAt(0);
				end++;
			}
		}
		character(code, start, end);
		return end;
	};
	/** Reads the character that a URL writes as the bytes at `at`, or a `%`, and returns where what follows starts. */
	const urlCharacter = (at: number): number => {
		URL_CHARACTER.lastIndex = at;
		PARTIAL_URL_CHARACTER.lastIndex = at;
		const bytes = URL_CHARACTER.exec(value)?.[0] ?? "";
		// One byte is the character's code. Text may be full of them, and a buffer for each takes far longer.
		let text = bytes && String.fromCharCode(Number.parseInt(bytes.slice(-2), 16));
		if (bytes.lastIndexOf("%") > 0) text = Buffer.from(bytes.replace(/%(?:25)*/g, ""), "hex").toString();
		// What is no character in UTF-8 has this one in its place.
		if (text.includes("\ufffd")) text = "";
		if ((text === "" || text === "%") && PARTIAL_URL_CHARACTER.test(value)) settle();
		const end = at + (text === "" ? 1 : bytes.length);
		for (const unit of (text || "%").split("")) character(unit.charCodeAt(0), at, end);
		return end;
	};

	for (let at = 0; at < value.length; ) {
		const code = value.charCodeAt(at);
		if (code === BACKSLASH) {
			at = backslashes(at);
		} else if (code === PERCENT) {
			at = urlCharacter(at);
		} else if (code < 0x80 && plain[code] > 0) {
			// Most of any text, in one go.
			endLetter();
			let next = count;
			for (let unit = plain[code]; unit > 0; unit = at < value.length ? (plain[value.charCodeAt(at)] ?? 0) : 0) {
				units[next] = unit;
				starts[next] = at;
				ends[next++] = ++at;
			}
			count = next;
		} else {
			character(code, at, ++at);
		}
	}
	endLetter();
	return { value, text: textOf(units, count), starts, ends, settled: settled ?? count, ambiguous };
}

/**
 * How many of `slashes` backslashes before a JSON escape are its own. Each time JSON holds the text it doubles them, and
 * those of the text before the escape: these are what is past a power of two.
 */
function escapeLength(slashes: number): number {
	return slashes & -slashes;
}

function textOf(units: Uint16Array, length: number): string {
	return Buffer.from(units.buffer, units.byteOffset, length * 2).toString("utf16le");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
