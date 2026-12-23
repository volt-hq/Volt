import { Buffer } from "node:buffer";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const IROH_REMOTE_REDACTED_BASH_OUTPUT_PATH = "[redacted bash output path]";
export const IROH_REMOTE_REDACTED_EXPORT_PATH = "[redacted export path]";
export const IROH_REMOTE_REDACTED_SESSION_FILE = "[redacted session file]";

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
	 * show part of a root.
	 */
	rootPrefixSuffix(value: string): number;
	/**
	 * Text redaction of text that holds values the host cut to a bound, each
	 * cut marked "…", anywhere in the text: where a cut fell may have left the
	 * start of a root, which is dropped too. A root left whole is redacted, also
	 * when its own end reads as such a start.
	 */
	sanitizeCutText(value: string): string;
}

interface IrohRemoteOutboundSanitizerContext {
	remoteWorkspacePath: string;
	workspacePath: string;
	/** Every redacted root in NFC, the longest first. */
	roots: readonly string[];
	/**
	 * Finds every redacted root, whole, in text: its names, each as the root has
	 * it, in NFC or in NFD, with any run of slashes and backslashes between them.
	 * Any character of a name may be escaped as in JSON or percent-encoded. Of two
	 * roots that start at one place it finds the longer. A root without names,
	 * `/`, is never found.
	 */
	whole: RegExp;
	/**
	 * Every redacted root as text may spell it: NFC and NFD, and on Windows with
	 * either separator, or with its backslashes escaped by JSON once or, in JSON
	 * inside JSON, twice.
	 */
	rootForms: string[];
}

type PathContinuationMode = "text" | "delimited";

/** The field-aware path sanitizer the remote profile's redaction runs on every frame. */
export function createIrohRemoteProjectionSanitizer(
	options: IrohRemoteSanitizerOptions,
): IrohRemoteProjectionSanitizer {
	const redaction = resolveRedaction(options);
	const context = createSanitizerContext(redaction);
	return {
		redaction,
		sanitizeText: (value) => sanitizeRemoteText(value, context),
		sanitizeValue: (value, preserveEntry) => sanitizeValue(value, context, undefined, preserveEntry),
		containsRoot: (value) => containsRoot(value, context),
		rootPrefixSuffix: (value) => rootPrefixSuffix(value, context),
		sanitizeCutText: (value) => sanitizeCutText(value, context),
	};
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

function createSanitizerContext(redaction: IrohRemoteRedaction): IrohRemoteOutboundSanitizerContext {
	// Compare and redact in a Unicode-normalization-insensitive way: macOS surfaces on-disk paths in NFD while a
	// configured root may be NFC (or vice versa), and a byte-exact compare would let a differently-composed form of an
	// in-workspace path bypass redaction and leak the real host path. Roots are compared in NFC, and in text each name of
	// one is found in either form and as the root has it, which may be neither: `\u00ea\u0323` is typed for `\u1ec7`.
	const workspacePath = redaction.workspacePath.normalize("NFC");
	// The longest first in NFC: decomposed letters may make a root longer than another below it.
	const nfcLength = (root: string) => root.normalize("NFC").length;
	const redactedRoots = [...redaction.roots].sort((left, right) => nfcLength(right) - nfcLength(left));
	const wholeRoots: string[] = [];
	// A root ends where no name character follows: `/root-old` is another directory, `/root|x` is the root. A longer root
	// may also follow directly, as `D:\work\repo` does in `D:\workD:\work\repo`: both are replaced.
	let end = "(?![\\w-])";
	for (const root of redactedRoots) {
		const names = rootPieces(root).join("");
		if (names === "") continue;
		wholeRoots.push(`${names}(?=${end})`);
		end = `(?:${names})?${end}`;
	}
	const whole = new RegExp(wholeRoots.join("|") || "(?!)", sep === "\\" ? "gi" : "g");
	const rootForms = [
		...new Set(
			redactedRoots.flatMap((root) =>
				[root.normalize("NFC"), root.normalize("NFD")].flatMap((form) =>
					sep === "\\"
						? [form, ...["/", "\\\\", "\\\\\\\\"].map((separator) => form.replaceAll("\\", separator))]
						: [form],
				),
			),
		),
	].filter((value) => value.length > 0);
	return {
		remoteWorkspacePath: redaction.remoteWorkspacePath,
		workspacePath,
		roots: [...new Set(redactedRoots.map((root) => root.normalize("NFC")))],
		whole,
		rootForms,
	};
}

/**
 * The pieces of the expression that finds `root` in text: its names, each as it is here, in NFC or in NFD, and between
 * two of them any run of slashes and backslashes, since JSON may write `/` as `\/` and doubles a backslash each time it
 * holds the text. `spelledName` says how a name may be written. What comes before the first name is the root's too:
 * - `/home/bob/repo`: exactly one slash. `ci//home/bob/repo` keeps its first.
 * - `D:\repo`: nothing.
 * - `\\nas\repo`, a network share: a whole run of two or more.
 *
 * A drive, `D:\`, is its one name where a separator follows, which is not part of the match. No other letter comes
 * before it, as in `id:/x`, unless that one ends an escape of JSON. None for `/`, which has no names.
 */
function rootPieces(root: string): string[] {
	if (/^[a-z]:\\$/i.test(root)) {
		return [`(?:(?<![a-z])|(?<=\\\\(?:[bfnrt]|u[0-9a-f]{4})))${spelledName(root.slice(0, 2), true)}(?=[\\\\/])`];
	}
	const names = root.split(/[\\/]+/).filter((name) => name.length > 0);
	if (names.length === 0) return [];
	const start = root.startsWith("\\\\") ? "(?<![\\\\/])[\\\\/]{2,}(?![\\\\/])" : root.startsWith("/") ? "/" : "";
	// A name holds no separator, so only a whole run can lead to the next one: the lookahead gives no part of it back.
	const separators = "[\\\\/]+(?![\\\\/])";
	return names.flatMap((name, index) => {
		const forms = new Set([name, name.normalize("NFC"), name.normalize("NFD")]);
		const before = index === 0 ? start : separators;
		return [before, `(?:${[...forms].map((form) => spelledName(form, before === "")).join("|")})`];
	});
}

/**
 * The expression that finds `name` with each character written in any of these ways:
 * - as itself;
 * - as JSON escapes it: `\"`, `\n`, or `\u00e9` for each UTF-16 unit, after any number of backslashes, since JSON inside
 *   JSON multiplies them. The separators before the character may have taken them all: one stands before it then;
 * - percent-encoded, as in a `file:` link: `%C3%A9`, its UTF-8 bytes.
 *
 * On Windows an escape may be that of the other case, as the character itself may.
 *
 * A `name` that `leads`, as a drive does, has nothing before it in the expression. The backslashes before its first
 * character are a whole run: tried from each backslash of a long one, the search would take quadratic time.
 */
function spelledName(name: string, leads: boolean): string {
	const backslashes = "\\\\*(?<=\\\\)";
	const eitherCase = (hex: string) => hex.replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
	return Array.from(name, (character, index) => {
		const cases = sep === "\\" ? [character, character.toLowerCase(), character.toUpperCase()] : [character];
		// Not `SS` for `ß`.
		const forms = [...new Set(cases)].filter((form) => form.length === character.length);
		const escapes = forms.map((form) =>
			form
				.split("")
				.map((unit) => `u${eitherCase(unit.charCodeAt(0).toString(16).padStart(4, "0"))}`)
				.join(backslashes),
		);
		const shortEscape = /^"\\([^u])"$/.exec(JSON.stringify(character))?.[1];
		if (shortEscape !== undefined) escapes.push(shortEscape);
		const encoded = forms.map((form) => eitherCase(Buffer.from(form).toString("hex").replace(/../g, "%$&")));
		const escaped = `${leads && index === 0 ? "(?<!\\\\)\\\\+" : backslashes}(?:${escapes.join("|")})`;
		return `(?:${[escapeRegExp(character), escaped, ...encoded].join("|")})`;
	}).join("");
}

function realRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return root;
	}
}

function containsRoot(value: string, context: IrohRemoteOutboundSanitizerContext): boolean {
	// Whatever text redaction would rewrite, including a root spelled without its drive on Windows.
	return sanitizeRemoteText(value, context) !== value;
}

function rootPrefixSuffix(value: string, context: IrohRemoteOutboundSanitizerContext): number {
	// Windows matches roots without regard to case.
	const text = sep === "\\" ? value.toLowerCase() : value;
	let longest = 0;
	for (const form of context.rootForms) {
		const root = sep === "\\" ? form.toLowerCase() : form;
		for (let length = Math.min(root.length - 1, text.length); length > longest; length--) {
			if (text.endsWith(root.slice(0, length))) {
				longest = length;
				break;
			}
		}
	}
	return longest;
}

function sanitizeCutText(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	const parts = value.split("…");
	const rest = parts.pop() ?? "";
	const cut = parts.map((kept) => {
		let end = kept.length - rootPrefixSuffix(kept, context);
		// `/home/bob/home` ends as it begins: what is dropped must not start inside a whole root and leave the rest of it.
		for (const { index, 0: root } of kept.matchAll(context.whole)) {
			if (index < end) end = Math.max(end, index + root.length);
		}
		return `${sanitizeRemoteText(kept.slice(0, end), context)}…`;
	});
	return `${cut.join("")}${sanitizeRemoteText(rest, context)}`;
}

function sanitizeValue(
	value: unknown,
	context: IrohRemoteOutboundSanitizerContext,
	fieldName: string | undefined,
	preserveEntry?: IrohRemoteSanitizerValuePreserver,
): unknown {
	if (typeof value === "string") {
		// A label or description the host cut: where it was cut may have left the start of a root.
		if (fieldName === "label" || fieldName === "description") return sanitizeCutText(value, context);
		return shouldTreatAsPathField(fieldName) ? sanitizePathField(value, context) : sanitizeRemoteText(value, context);
	}
	if (Array.isArray(value)) {
		return value.map((entry) => sanitizeValue(entry, context, fieldName, preserveEntry));
	}
	if (!isRecord(value)) {
		return value;
	}

	const sanitized: Record<string, unknown> = Object.create(null);
	for (const [key, entry] of Object.entries(value)) {
		if (OMIT_REMOTE_HOST_LOCAL_FIELDS.has(key)) {
			continue;
		}
		const sanitizedEntry =
			preserveEntry?.(value, key, entry) === true || shouldPreserveOpaqueStringEntry(value, key, entry, context)
				? entry
				: sanitizeValue(entry, context, key, preserveEntry);
		if (sanitizedEntry !== undefined) {
			setSanitizedObjectEntry(sanitized, sanitizeObjectKey(key, context), sanitizedEntry);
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

function sanitizePathField(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	if (hasPathListSeparator(value)) {
		return sanitizeRemoteText(value, context);
	}
	const belowWorkspace = normalizeWorkspacePath(value, [context.workspacePath], context);
	if (belowWorkspace) {
		return belowWorkspace;
	}
	// `/workspace/../srv/repo` is no remote path: it climbs out of the remote workspace, and may reach a root.
	if (
		isRemoteWorkspacePath(value, context) &&
		normalizeWorkspacePath(value, [context.remoteWorkspacePath.normalize("NFC")], context)
	) {
		return value;
	}
	const placeholder = hostFilePlaceholder(value);
	if (placeholder) {
		return placeholder;
	}
	// A value that holds a second path is text: resolved as one path, it would show the root of the second.
	const holdsSecondPath = [...value.matchAll(context.whole)].some(
		({ index }) => index > 0 && isPathPrefixBoundary(value, index),
	);
	const belowRoot = holdsSecondPath ? undefined : normalizeWorkspacePath(value, context.roots, context);
	if (belowRoot) {
		return belowRoot;
	}
	if (isTildePath(value)) {
		return replaceRoots(sanitizePathToken(value, "", context), context);
	}
	if (isAbsolute(value) || isWindowsAbsolutePath(value) || isWindowsUncPath(value) || isFileUrl(value)) {
		return replaceRoots(value, context);
	}
	return sanitizeRemoteText(value, context);
}

/** `value` with every root replaced, wherever it stands. What follows one stays as it was written. */
function sanitizeRemoteText(
	value: string,
	context: IrohRemoteOutboundSanitizerContext,
	mode: PathContinuationMode = "text",
): string {
	return replaceRoots(sanitizePathOccurrences(value, context, mode), context);
}

function replaceRoots(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	// A global expression's `replace` starts from the beginning and leaves `lastIndex` at 0: it is reused.
	return value.replace(context.whole, () => context.remoteWorkspacePath);
}

function sanitizeObjectKey(value: string, context: IrohRemoteOutboundSanitizerContext): string {
	return sanitizeRemoteText(value, context, "delimited");
}

function setSanitizedObjectEntry(target: Record<string, unknown>, key: string, value: unknown): void {
	target[getUniqueObjectKey(target, key)] = value;
}

function getUniqueObjectKey(target: Record<string, unknown>, key: string): string {
	if (!hasOwnEntry(target, key)) {
		return key;
	}
	let index = 2;
	while (hasOwnEntry(target, `${key} (${index})`)) {
		index++;
	}
	return `${key} (${index})`;
}

function hasOwnEntry(value: object, key: string): boolean {
	return Object.hasOwn(value, key);
}

/** The path `value` below the first of `roots` that holds it, as the remote path it stands for, with forward slashes. */
function normalizeWorkspacePath(
	value: string,
	roots: readonly string[],
	context: IrohRemoteOutboundSanitizerContext,
): string | undefined {
	// An escaped share path resolves to no share: it would be read against the drive or share the process runs in.
	if (!isAbsolute(value) || isEscapedWindowsUncPath(value)) {
		return undefined;
	}
	const candidatePath = resolve(value).normalize("NFC");
	for (const root of roots) {
		const relativePath = relative(root, candidatePath);
		if (relativePath === "") {
			return context.remoteWorkspacePath;
		}
		if (relativePath.startsWith(`..${sep}`) || relativePath === ".." || isAbsolute(relativePath)) {
			continue;
		}
		return `${context.remoteWorkspacePath}/${toPosixPath(relativePath)}`;
	}
	return undefined;
}

/**
 * The first index from `from` where a path may start: a `/`, `~`, or `\`; an
 * ASCII letter followed by `:` (a Windows drive); or an `f` four characters
 * before a `:` (`file:`). Every start the path predicates accept is one of
 * these, so the text between two candidates holds no path start.
 */
function nextPathCandidate(value: string, from: number): number {
	for (let index = from; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code === 0x2f || code === 0x7e || code === 0x5c) return index;
		const lower = code | 0x20;
		if (lower >= 0x61 && lower <= 0x7a) {
			if (value.charCodeAt(index + 1) === 0x3a) return index;
			if (lower === 0x66 && value.charCodeAt(index + 4) === 0x3a) return index;
		}
	}
	return -1;
}

function sanitizePathOccurrences(
	value: string,
	context: IrohRemoteOutboundSanitizerContext,
	mode: PathContinuationMode,
): string {
	let index = nextPathCandidate(value, 0);
	if (index === -1) return value;
	let sanitized = "";
	/** Where the text not yet copied starts. */
	let copied = 0;
	while (index !== -1) {
		if (
			startsFileUrlAt(value, index) ||
			startsTildePathAt(value, index) ||
			startsWindowsPathAt(value, index) ||
			startsEscapedWindowsUncPathAt(value, index) ||
			startsWindowsUncPathAt(value, index) ||
			startsPosixPathAt(value, index)
		) {
			const tokenMode = mode === "delimited" || isDelimitedPathToken(value, index) ? "delimited" : "text";
			const tokenEnd = findPathTokenEnd(value, index, context, tokenMode);
			sanitized += value.slice(copied, index);
			sanitized += sanitizePathToken(value.slice(index, tokenEnd), value.slice(0, index), context);
			copied = tokenEnd;
			index = nextPathCandidate(value, tokenEnd);
		} else {
			index = nextPathCandidate(value, index + 1);
		}
	}
	return sanitized + value.slice(copied);
}

/** The path `value`, which stands in text after `before`, for `replaceRoots` to find the roots in. */
function sanitizePathToken(value: string, before: string, context: IrohRemoteOutboundSanitizerContext): string {
	const { path, suffix } = splitTrailingPathPunctuation(value);
	if (path === "/") {
		return value;
	}
	const placeholder = hostFilePlaceholder(path);
	if (
		placeholder &&
		!isRemoteWorkspacePath(path, context) &&
		normalizeWorkspacePath(path, [context.workspacePath], context) === undefined
	) {
		return `${placeholder}${suffix}`;
	}
	return `${resolveToRoot(path, before, context)}${suffix}`;
}

// The start of a path through its last `.` or `..`. A piece that ends in a dot without being one ends the search: a new
// path starts in it, as in `node_modules ../b`, or in `a\n../b`, a line break in JSON.
const DOTTED_START_POSIX = /^(?:(?:[^/]*[^/.]|\.{0,2})\/)*\.{1,2}(?=\/|$)/;
const DOTTED_START_WINDOWS = /^(?:(?:[^\\/]*[^\\/.]|\.{0,2})[\\/])*\.{1,2}(?=[\\/]|$)/;

/**
 * `path`, which stands in text after `before`, with the root it reaches in full, where `.`, `..` or on Windows a missing
 * drive hide it: resolved through its last `.` or `..`, and as it is from there on, since that may hold escapes of JSON
 * and further paths. A path that reaches no root stays as it is.
 */
function resolveToRoot(path: string, before: string, context: IrohRemoteOutboundSanitizerContext): string {
	// An escaped share path resolves to no share: it would be read against the drive or share the process runs in.
	if (!isAbsolute(path) || isEscapedWindowsUncPath(path)) return path;
	const start = path.match(sep === "\\" ? DOTTED_START_WINDOWS : DOTTED_START_POSIX)?.[0] ?? "";
	const resolved = (value: string) => toPosixPath(resolve("/", value)).replace(/\/$/, "");
	// The drive or share the process runs in, which a path that starts with one separator is on. None on POSIX.
	const added = /^[\\/](?![\\/])/.test(path) ? resolved("") : "";
	if (start === "" && added === "") return path;
	const result = resolved(start) + path.slice(start.length);
	const root = result.search(context.whole);
	if (root === -1) return path;
	// The drive is part of the root that starts there, unless the text has it already, as in `\nD:/repo` in JSON. It is
	// none of a root further on, as in `/p:OutDir=D:\repo`. No drive before a path is written longer than `\u0044:`: a
	// path starts after a `:`, but not after `%3A` or `\u003a`.
	const drive = new RegExp(`${spelledName(added, true)}$`, "i");
	return root === 0 && !drive.test(before.slice(-"\\u0044:".length)) ? result : result.slice(added.length);
}

function splitTrailingPathPunctuation(value: string): { path: string; suffix: string } {
	const match = value.match(/[),.;:!?}\]]+$/);
	if (!match) {
		return { path: value, suffix: "" };
	}
	const suffix = match[0];
	return { path: value.slice(0, -suffix.length), suffix };
}

function isRemoteWorkspacePath(value: string, context: IrohRemoteOutboundSanitizerContext): boolean {
	// Text of a Windows host that was redacted before has a backslash after it.
	const next = value[context.remoteWorkspacePath.length];
	return value.startsWith(context.remoteWorkspacePath) && (next === undefined || next === "/" || next === sep);
}

/** What stands for the path of a file the host keeps for itself: a command log, a session file, or an export. */
function hostFilePlaceholder(value: string): string | undefined {
	if (/(?:^|[/\\])volt-bash-[A-Za-z0-9_-]+\.log$/.test(value)) {
		return IROH_REMOTE_REDACTED_BASH_OUTPUT_PATH;
	}
	if (/[/\\]sessions[/\\].+\.jsonl$/.test(value)) {
		return IROH_REMOTE_REDACTED_SESSION_FILE;
	}
	if (/(?:^|[/\\])Volt-session-[^/\\]+\.html$/.test(value)) {
		return IROH_REMOTE_REDACTED_EXPORT_PATH;
	}
	return undefined;
}

function startsFileUrlAt(value: string, index: number): boolean {
	if (!isPathPrefixBoundary(value, index)) {
		return false;
	}
	return value.slice(index, index + "file://".length).toLowerCase() === "file://";
}

function startsTildePathAt(value: string, index: number): boolean {
	if (!isPathPrefixBoundary(value, index)) {
		return false;
	}
	return isTildePath(value.slice(index));
}

function startsWindowsPathAt(value: string, index: number): boolean {
	if (!isPathPrefixBoundary(value, index)) {
		return false;
	}
	return /^[A-Za-z]:[\\/]/.test(value.slice(index));
}

function startsWindowsUncPathAt(value: string, index: number): boolean {
	if (!isPathPrefixBoundary(value, index)) {
		return false;
	}
	return isWindowsUncPath(value.slice(index));
}

function startsEscapedWindowsUncPathAt(value: string, index: number): boolean {
	if (!isPathPrefixBoundary(value, index)) {
		return false;
	}
	return isEscapedWindowsUncPath(value.slice(index));
}

function startsPosixPathAt(value: string, index: number): boolean {
	if (value[index] !== "/" || !isPathPrefixBoundary(value, index)) {
		return false;
	}
	if (value[index - 1] === ":" && value[index + 1] === "/") {
		return false;
	}
	if (isRelativePathSeparatorAt(value, index)) {
		return false;
	}
	return !isInsideUrlToken(value, index);
}

function isRelativePathSeparatorAt(value: string, index: number): boolean {
	const previousIndex = findPreviousNonWhitespaceIndex(value, index - 1);
	const nextIndex = findNextNonWhitespaceIndex(value, index + 1);
	if (previousIndex === undefined || nextIndex === undefined) {
		return false;
	}
	if (!isRelativePathSegmentCharacter(value[previousIndex]) || !isRelativePathSegmentCharacter(value[nextIndex])) {
		return false;
	}
	const segmentEnd = findPathSegmentEnd(value, nextIndex);
	const nextSegment = stripTrailingPathPunctuation(value.slice(nextIndex, segmentEnd));
	if (hasPathSeparator(nextSegment)) {
		return false;
	}
	const previousSegmentStart = findPathTokenStart(value, previousIndex + 1);
	const previousSegment = value.slice(previousSegmentStart, previousIndex + 1);
	return isPlainRelativePathSegment(previousSegment) && looksLikeRelativeFileNameSegment(nextSegment);
}

function isPathPrefixBoundary(value: string, index: number): boolean {
	if (index === 0) {
		return true;
	}
	const prefix = value[index - 1];
	return /\s/.test(prefix) || "\"'`([{<>=,:;|".includes(prefix);
}

function isDelimitedPathToken(value: string, index: number): boolean {
	if (index === 0) {
		return false;
	}
	return "\"'`|".includes(value[index - 1]);
}

function isInsideUrlToken(value: string, index: number): boolean {
	const tokenStart = findPathTokenStart(value, index);
	const prefix = value.slice(tokenStart, index);
	return /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]*$/.test(prefix);
}

function findPathTokenStart(value: string, index: number): number {
	let tokenStart = index;
	while (tokenStart > 0 && !isPathTokenStartDelimiter(value[tokenStart - 1])) {
		tokenStart--;
	}
	return tokenStart;
}

function findPreviousNonWhitespaceIndex(value: string, index: number): number | undefined {
	for (let cursor = index; cursor >= 0; cursor--) {
		if (!isPathTokenWhitespace(value[cursor])) {
			return cursor;
		}
	}
	return undefined;
}

function findNextNonWhitespaceIndex(value: string, index: number): number | undefined {
	for (let cursor = index; cursor < value.length; cursor++) {
		if (!isPathTokenWhitespace(value[cursor])) {
			return cursor;
		}
	}
	return undefined;
}

function findPathTokenEnd(
	value: string,
	index: number,
	context: IrohRemoteOutboundSanitizerContext,
	mode: PathContinuationMode,
): number {
	let tokenEnd = index;
	while (tokenEnd < value.length && !isPathTokenDelimiter(value, tokenEnd)) {
		if (isPathTokenWhitespace(value[tokenEnd])) {
			const continuation = findPathContinuation(value, index, tokenEnd, context, mode);
			if (continuation === undefined) {
				break;
			}
			tokenEnd = continuation.end;
			if (!continuation.canContinue) {
				break;
			}
			continue;
		}
		tokenEnd++;
	}
	return tokenEnd;
}

function findPathContinuation(
	value: string,
	tokenStart: number,
	whitespaceStart: number,
	context: IrohRemoteOutboundSanitizerContext,
	mode: PathContinuationMode,
): { canContinue: boolean; end: number } | undefined {
	let continuationStart = whitespaceStart;
	while (continuationStart < value.length && isPathTokenWhitespace(value[continuationStart])) {
		continuationStart++;
	}
	if (continuationStart === whitespaceStart || continuationStart >= value.length) {
		return undefined;
	}
	if (
		startsFileUrlAt(value, continuationStart) ||
		startsTildePathAt(value, continuationStart) ||
		startsWindowsPathAt(value, continuationStart) ||
		startsEscapedWindowsUncPathAt(value, continuationStart) ||
		startsWindowsUncPathAt(value, continuationStart) ||
		startsPosixPathAt(value, continuationStart)
	) {
		return undefined;
	}
	const prefix = value.slice(tokenStart, whitespaceStart);
	if (endsWithPathTokenPunctuation(prefix)) {
		return undefined;
	}
	const segmentEnd = findPathSegmentEnd(value, continuationStart);
	const segment = value.slice(continuationStart, segmentEnd);
	if (startsColonAdjacentPathSegment(segment)) {
		return undefined;
	}
	if (segment.includes("://")) {
		return undefined;
	}
	if (hasPathSeparator(segment)) {
		if (!shouldContinuePathAcrossWhitespace(prefix, segment, context)) {
			return undefined;
		}
		return { canContinue: true, end: segmentEnd };
	}
	if (!shouldConsumePlainPathContinuation(prefix, segment, context, mode)) {
		return undefined;
	}
	return { canContinue: true, end: segmentEnd };
}

function findPathSegmentEnd(value: string, index: number): number {
	let segmentEnd = index;
	while (segmentEnd < value.length && !isPathSegmentDelimiter(value, segmentEnd)) {
		segmentEnd++;
	}
	return segmentEnd;
}

function shouldConsumePlainPathContinuation(
	prefix: string,
	segment: string,
	context: IrohRemoteOutboundSanitizerContext,
	mode: PathContinuationMode,
): boolean {
	const combined = `${prefix} ${stripTrailingPathPunctuation(segment)}`;
	const baseAllowed =
		normalizeWorkspacePath(prefix, [context.workspacePath], context) === undefined &&
		normalizeWorkspacePath(combined, [context.workspacePath], context) === undefined &&
		looksLikeIncompletePathName(prefix) &&
		looksLikePlainPathNameSegment(segment) &&
		!isProsePathContinuationWord(stripTrailingPathPunctuation(segment));
	if (!baseAllowed) {
		return false;
	}
	if (looksLikeUserHomePath(prefix)) {
		return true;
	}
	return (
		mode === "delimited" ||
		hasPathTokenWhitespace(prefix) ||
		isCommonPathNameSegment(segment) ||
		looksLikeCapitalizedPathNameSegment(segment)
	);
}

function shouldContinuePathAcrossWhitespace(
	prefix: string,
	segment: string,
	context: IrohRemoteOutboundSanitizerContext,
): boolean {
	return (
		normalizeWorkspacePath(prefix, [context.workspacePath], context) === undefined &&
		looksLikeIncompletePathName(prefix) &&
		looksLikePathContinuationSegment(segment)
	);
}

function looksLikeIncompletePathName(value: string): boolean {
	const lastSegment = getLastPathSegment(value);
	return (
		(isAbsolute(value) ||
			isTildePath(value) ||
			isWindowsAbsolutePath(value) ||
			isWindowsUncPath(value) ||
			isFileUrl(value)) &&
		lastSegment.length > 0 &&
		!lastSegment.includes(".")
	);
}

function looksLikePlainPathNameSegment(value: string): boolean {
	const trimmed = stripTrailingPathPunctuation(value);
	return /^[A-Za-z0-9._-]/.test(trimmed);
}

function isRelativePathSegmentCharacter(value: string | undefined): boolean {
	return value !== undefined && /[A-Za-z0-9._-]/.test(value);
}

function isPlainRelativePathSegment(value: string): boolean {
	return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";
}

function looksLikeRelativeFileNameSegment(value: string): boolean {
	return isPlainRelativePathSegment(value) && /(?:^\.|.+\.[A-Za-z0-9]+$)/.test(value);
}

function looksLikeCapitalizedPathNameSegment(value: string): boolean {
	const trimmed = stripTrailingPathPunctuation(value);
	return /^[A-Z][A-Za-z0-9._-]*$/.test(trimmed);
}

function looksLikePathContinuationSegment(value: string): boolean {
	const trimmed = stripTrailingPathPunctuation(value);
	if (/^and[/\\]or$/i.test(trimmed)) {
		return false;
	}
	const parts = trimmed.split(/[\\/]+/).filter((part) => part.length > 0);
	if (parts[0] && isProsePathContinuationWord(parts[0])) {
		return false;
	}
	return parts.length >= 2;
}

function hasPathSeparator(value: string): boolean {
	return value.includes("/") || value.includes("\\");
}

function isProsePathContinuationWord(value: string): boolean {
	const normalized = value.toLowerCase();
	return (
		normalized === "and" ||
		normalized === "badly" ||
		normalized === "crashed" ||
		normalized === "done" ||
		normalized === "exists" ||
		normalized === "failed" ||
		normalized === "found" ||
		normalized === "missing" ||
		normalized === "not" ||
		normalized === "or" ||
		normalized === "suffix"
	);
}

function isCommonPathNameSegment(value: string): boolean {
	const normalized = stripTrailingPathPunctuation(value).toLowerCase();
	return (
		normalized === "app" ||
		normalized === "build" ||
		normalized === "cache" ||
		normalized === "config" ||
		normalized === "data" ||
		normalized === "dist" ||
		normalized === "log" ||
		normalized === "logs" ||
		normalized === "project" ||
		normalized === "temp" ||
		normalized === "tmp"
	);
}

function startsColonAdjacentPathSegment(value: string): boolean {
	return /^[^/\\\s]+:[/\\]/.test(value);
}

function getLastPathSegment(value: string): string {
	const separatorIndex = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
	return separatorIndex === -1 ? value : value.slice(separatorIndex + 1);
}

function looksLikeUserHomePath(value: string): boolean {
	return /^\/Users\/[^/]+$/.test(value) || /^[A-Za-z]:[\\/]Users[\\/][^\\/]+$/.test(value);
}

function endsWithPathTokenPunctuation(value: string): boolean {
	return /[),.;:!?}\]]$/.test(value);
}

function stripTrailingPathPunctuation(value: string): string {
	return value.replace(/[),.;:!?}\]]+$/, "");
}

function isPathTokenDelimiter(value: string, index: number): boolean {
	const character = value[index];
	return (
		character === "\n" ||
		character === "\r" ||
		character === '"' ||
		character === "`" ||
		character === "<" ||
		character === ">" ||
		character === "|" ||
		isEscapedPathQuote(value, index) ||
		isPathListSeparator(value, index) ||
		(character === "'" && isLikelyClosingSingleQuote(value, index))
	);
}

function isPathTokenStartDelimiter(value: string): boolean {
	return /\s/.test(value) || "\"'<>|".includes(value);
}

function isPathSegmentDelimiter(value: string, index: number): boolean {
	return isPathTokenWhitespace(value[index]) || isPathTokenDelimiter(value, index);
}

function isPathTokenWhitespace(value: string): boolean {
	return value === " " || value === "\t";
}

function hasPathTokenWhitespace(value: string): boolean {
	return value.includes(" ") || value.includes("\t");
}

function hasPathListSeparator(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		if (isPathListSeparator(value, index)) {
			return true;
		}
	}
	return false;
}

function isEscapedPathQuote(value: string, index: number): boolean {
	return value[index] === "\\" && value[index + 1] === '"';
}

function isPathListSeparator(value: string, index: number): boolean {
	if (!":;,".includes(value[index])) {
		return false;
	}
	if (value[index] === ":" && index > 0 && startsWindowsPathAt(value, index - 1)) {
		return false;
	}
	const pathStart = index + 1;
	return (
		startsFileUrlAt(value, pathStart) ||
		startsTildePathAt(value, pathStart) ||
		startsWindowsPathAt(value, pathStart) ||
		startsEscapedWindowsUncPathAt(value, pathStart) ||
		startsWindowsUncPathAt(value, pathStart) ||
		startsPosixPathAt(value, pathStart)
	);
}

function isLikelyClosingSingleQuote(value: string, index: number): boolean {
	const previous = value[index - 1];
	const next = value[index + 1];
	if (next === undefined || '"`<>),.;:!?}]'.includes(next)) {
		return true;
	}
	if (previous !== undefined && /[A-Za-z0-9]/.test(previous)) {
		const tokenStart = findPathTokenStart(value, index);
		return !looksLikeIncompletePathName(value.slice(tokenStart, index));
	}
	if (!/\s/.test(next)) {
		return false;
	}
	return true;
}

function toPosixPath(value: string): string {
	return value.split(sep).join("/");
}

function isWindowsAbsolutePath(value: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(value);
}

function isWindowsUncPath(value: string): boolean {
	return /^\\\\[^\\]+\\[^\\]+/.test(value);
}

function isEscapedWindowsUncPath(value: string): boolean {
	return /^\\\\\\\\[^\\]+\\\\[^\\]+/.test(value);
}

function isTildePath(value: string): boolean {
	return /^~[^/\\\s]*(?:$|[\\/])/.test(value);
}

function isFileUrl(value: string): boolean {
	return value.slice(0, "file://".length).toLowerCase() === "file://";
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
