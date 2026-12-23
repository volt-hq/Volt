/**
 * How a redacted root is found in text (#1529): by its names, with any run of
 * slashes and backslashes between them. However JSON text spells a path below
 * a root, a paired phone reads every value as it was, with `/workspace` for
 * the root. On Windows (#1551) it sees no name of a root, whichever separators
 * the path is written with. A field that is one path (#1552) is resolved, `..`
 * included, below whichever root holds it, and has forward slashes.
 */

import type * as Fs from "node:fs";
import type * as Path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIrohRemoteProjectionSanitizer } from "../src/core/remote/iroh/sanitizer.ts";

// The path rules of macOS and Linux on every platform, or those of Windows while a test asks for them. No root is
// looked up: none exists.
const rules = vi.hoisted(() => ({ platform: "posix" as "posix" | "win32" }));
vi.mock("node:path", async (importOriginal) => {
	const path = await importOriginal<typeof Path>();
	return {
		...path,
		isAbsolute: (value: string) => path[rules.platform].isAbsolute(value),
		relative: (from: string, to: string) => path[rules.platform].relative(from, to),
		resolve: (...paths: string[]) => path[rules.platform].resolve(...paths),
		get sep() {
			return path[rules.platform].sep;
		},
	};
});
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	realpathSync: (path: string) => path,
}));

const WORKSPACE = "/home/josé/my repo";
const PARENT_CHECKOUT = "/srv/build box/checkout";
const ROOTS = [WORKSPACE, PARENT_CHECKOUT];

const sanitizer = createIrohRemoteProjectionSanitizer({
	workspacePath: WORKSPACE,
	additionalRedactedPaths: [PARENT_CHECKOUT],
});

/** `text` with `to` for every `from` where `flags`, read in turn, say so. */
function swapped(text: string, from: string, to: string, flags: readonly boolean[]): string {
	let index = 0;
	return text.replaceAll(from, () => (flags[index++] ? to : from));
}

/** `value` as JSON text, once for each of `depths`, which say of every `/` in turn whether it is written `\/` there. */
function written(value: string, depths: readonly (readonly boolean[])[]): string {
	return depths.reduce((text, escaped) => swapped(JSON.stringify(text), "/", String.raw`\/`, escaped), value);
}

function parsed(text: string, depth: number): string {
	return depth === 0 ? text : parsed(JSON.parse(text) as string, depth - 1);
}

/** `value` plainly, and as JSON with every `/` written `\/`. */
const plainAndJson = (value: string): string[] => [value, JSON.stringify(value).replaceAll("/", String.raw`\/`)];

// The text between paths holds no name of a root and no `/`. It starts with neither a letter, a digit, `_` nor `-`:
// directly after a root, one of those would make it the name of another directory.
const FILLERS = [
	" ",
	String.raw` matched \d+\s `,
	`\n${String.raw`matched \d+\s`}\n`,
	' "quoted" ',
	'"',
	": ",
	"|",
	String.raw` C:\other\b.ts `,
];
/** After a path, each starts the next one directly after a line break or a tab that itself directly follows a path. */
const BREAKS = ["\t", "\n", `\t${String.raw`C:\other\b.ts`}\n`];
const filler = fc.constantFrom(...FILLERS, ...BREAKS);

// A path below the workspace is still resolved, which would take a separator off its end, take out `.` and `..`, and
// compose its letters: no path here ends in a separator or has such a segment, and all of it is NFC.
const path = fc.tuple(
	fc.constantFrom(...ROOTS),
	fc
		.array(fc.constantFrom("src", "a.ts", "two words", "café", String.raw`back\slash`), { maxLength: 3 })
		.map((names) => names.map((name) => `/${name}`).join("")),
);

/** Up to three paths with text between them, each root a piece of its own. */
const piecesOf = (path: fc.Arbitrary<string[]>, between = filler): fc.Arbitrary<string[]> =>
	fc
		.tuple(
			fc.option(filler, { nil: "" }),
			path,
			fc.array(fc.tuple(between, path), { maxLength: 2 }),
			fc.option(filler, { nil: "" }),
		)
		.map(([before, first, more, after]) => [before, ...first, ...more.flat(2), after]);

/** The most slashes a path can hold: four in a root, a network share's, and three below it. */
const PATH_SLASHES = 7;
const SLASHES = 3 * PATH_SLASHES;
const depths = fc.array(fc.array(fc.boolean(), { minLength: SLASHES, maxLength: SLASHES }), { maxLength: 3 });

describe("a redacted root in text", () => {
	it("is replaced however JSON spells its path, and every value stays otherwise as it was", () => {
		fc.assert(
			fc.property(piecesOf(path), depths, (pieces, depths) => {
				const redacted = sanitizer.sanitizeText(written(pieces.join(""), depths));
				expect(parsed(redacted, depths.length)).toBe(
					pieces.map((piece) => (ROOTS.includes(piece) ? "/workspace" : piece)).join(""),
				);
			}),
			{ numRuns: 2_000 },
		);
	});

	it.each(plainAndJson(`see ${WORKSPACE}-old/src/a.ts`))("is not a sibling whose name starts with its: %s", (text) => {
		expect(sanitizer.sanitizeText(text)).toBe(text);
	});

	it("starts at one slash", () => {
		expect(sanitizer.sanitizeText(`ci/${WORKSPACE}/src`)).toBe("ci//workspace/src");
	});

	it("is not every slash when the workspace is the file system's root", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "/" });
		expect(sanitizeText("either / or")).toBe("either / or");
	});

	it("is replaced when a folder's name holds a backslash", () => {
		const root = String.raw`/home/josé/my\repo`;
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: root });
		const [plain, json] = plainAndJson(`see ${root}/src/a.ts`);
		expect(sanitizeText(plain)).toBe("see /workspace/src/a.ts");
		expect(JSON.parse(sanitizeText(json))).toBe("see /workspace/src/a.ts");
	});

	it.each(["/", "\\"])("is looked for in linear time after a long run of %s", (separator) => {
		const run = separator.repeat(200_000);
		// The run by a short name, so that a failure does not print it.
		const redacted = (text: string) => sanitizer.sanitizeText(text).replace(run, "[run]");
		const redactedCut = (text: string) => sanitizer.sanitizeCutText(text).replace(run, "[run]");
		expect(redacted(`/home${run}josé/my repo/src`)).toBe("/workspace/src");
		expect(redactedCut(`/home${run}josé/my repo/src…`)).toBe("/workspace/src…");
		expect(redacted(`/home${run}other/src`)).toBe("/home[run]other/src");
		expect(redactedCut(`/home${run}other/src…`)).toBe("/home[run]other/src…");
	});
});

interface WindowsRoots {
	readonly kind: string;
	readonly workspace: string;
	readonly additional: string;
	/** The text that may stand between two paths. */
	readonly between: readonly string[];
}

const ON_DRIVE: WindowsRoots = {
	kind: "a drive",
	workspace: String.raw`D:\jörg\my repo`,
	additional: String.raw`D:\build box\checkout`,
	between: [...FILLERS, ...BREAKS],
};
const ON_SHARE: WindowsRoots = {
	kind: "a network share",
	workspace: String.raw`\\nas\jörg\my repo`,
	additional: String.raw`\\nas\build box\checkout`,
	// A path below the workspace is resolved together with a share's path directly after such a break, which takes away one
	// of the two separators the share starts with. The part of #1529 "Leave the text after a hidden host path as it was
	// written" ends that, and adds the breaks here.
	between: FILLERS,
};

const windowsSanitizer = ({ workspace, additional }: WindowsRoots) =>
	createIrohRemoteProjectionSanitizer({ workspacePath: workspace, additionalRedactedPaths: [additional] });

/** A path below a root, with each separator a `\` or a `/`. */
const windowsPath = ({ workspace, additional }: WindowsRoots): fc.Arbitrary<string[]> =>
	fc
		.tuple(
			fc.constantFrom(workspace, additional),
			fc.array(fc.constantFrom("src", "a.ts", "two words", "café"), { maxLength: 3 }),
			fc.array(fc.boolean(), { minLength: PATH_SLASHES, maxLength: PATH_SLASHES }),
		)
		.map(([root, names, forward]) => [swapped([root, ...names].join("\\"), "\\", "/", forward)]);

/** `value` as JSON text one, two and three deep, with every `/` written `\/` each time. */
const jsonOneToThreeDeep = (value: string): string[] =>
	[1, 2, 3].map((depth) => written(value, Array(depth).fill(Array(100).fill(true))));

describe("a redacted root in text on Windows", () => {
	beforeEach(() => {
		rules.platform = "win32";
		vi.spyOn(process, "cwd").mockReturnValue(String.raw`C:\work`);
	});

	afterEach(() => {
		rules.platform = "posix";
		vi.restoreAllMocks();
	});

	describe.each([ON_DRIVE, ON_SHARE])("on $kind", (roots) => {
		it("shows none of its names, however its path is written", () => {
			const sanitizer = windowsSanitizer(roots);
			const names = `${roots.workspace}\\${roots.additional}`.toLowerCase().split(/\\+/).filter(Boolean);
			fc.assert(
				fc.property(piecesOf(windowsPath(roots), fc.constantFrom(...roots.between)), depths, (pieces, depths) => {
					const redacted = sanitizer.sanitizeText(written(pieces.join(""), depths)).toLowerCase();
					expect(
						names.filter((name) => redacted.includes(name)),
						redacted,
					).toEqual([]);
				}),
				{ numRuns: 2_000 },
			);
		});

		it("is not a sibling whose name starts with its", () => {
			const { sanitizeText } = windowsSanitizer(roots);
			for (const text of plainAndJson(String.raw`see ${roots.workspace}-old\src\a.ts`)) {
				expect(sanitizeText(text)).toBe(text);
			}
		});

		it.each(["/", "\\"])("is looked for in linear time after a long run of %s", (separator) => {
			const sanitizer = windowsSanitizer(roots);
			const run = separator.repeat(200_000);
			// The run by a short name, so that a failure does not print it.
			const redacted = (text: string) => sanitizer.sanitizeText(text).replace(run, "[run]");
			const redactedCut = (text: string) => sanitizer.sanitizeCutText(text).replace(run, "[run]");
			for (const root of [roots.workspace, roots.additional]) {
				const [, first, rest] = root.match(/^(\\*[^\\]+)\\(.+)$/) ?? [];
				expect(redacted(`${first}${run}${rest}/src`)).toBe("/workspace/src");
				expect(redactedCut(`${first}${run}${rest}/src…`)).toBe("/workspace/src…");
				expect(redacted(`${first}${run}other/src`)).toBe(`${first}[run]other/src`);
				expect(redactedCut(`${first}${run}other/src…`)).toBe(`${first}[run]other/src…`);
			}
		});
	});

	it.each([
		["a folder on a drive", ON_DRIVE.workspace, "D:/jörg/my repo/src/a.ts"],
		["a folder on a network share", ON_SHARE.workspace, "//nas/jörg/my repo/src/a.ts"],
		["a drive", "D:\\", "D:/src/a.ts"],
	])("is replaced in JSON that escapes the slashes of its path, for %s", (_name, workspacePath, path) => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath });
		for (const [index, text] of jsonOneToThreeDeep(`built\n${path}`).entries()) {
			expect(parsed(sanitizeText(text), index + 1), text).toBe("built\n/workspace/src/a.ts");
		}
	});

	it("leaves the line breaks around it in JSON when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		for (const [index, text] of jsonOneToThreeDeep("built\nD:\\\nnext").entries()) {
			expect(parsed(sanitizeText(text), index + 1), text).toBe("built\n/workspace/\nnext");
		}
	});

	it("is replaced directly after a line break that JSON spells by its code when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		let text = JSON.stringify("built\nD:\\src\\a.ts").replace(String.raw`\n`, String.raw`\u000a`);
		for (const depth of [1, 2, 3]) {
			expect(parsed(sanitizeText(text), depth), text).toBe("built\n/workspace/src/a.ts");
			text = JSON.stringify(text);
		}
	});

	it("is not the end of a longer word when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		expect(sanitizeText("id:/x")).toBe("id:/x");
	});

	it("is replaced where a longer root directly follows it", () => {
		const { sanitizeText } = windowsSanitizer(ON_DRIVE);
		expect(sanitizeText(String.raw`a.ts${ON_DRIVE.workspace}${ON_DRIVE.additional}\src`)).toBe(
			"a.ts/workspace/workspace/src",
		);
	});
});

interface FieldRoots {
	readonly kind: string;
	readonly platform: "posix" | "win32";
	/** The working directory: a Windows path without its drive is on this one's. */
	readonly cwd: string;
	readonly workspace: string;
	readonly additional: string;
	/** Further ways to write src/a.ts below the additional root. */
	readonly spellings: readonly string[];
}

const FIELD_ROOTS: readonly FieldRoots[] = [
	{
		kind: "macOS and Linux",
		platform: "posix",
		cwd: "/work",
		workspace: WORKSPACE,
		additional: PARENT_CHECKOUT,
		spellings: [
			"/srv/other/../build box/checkout/src/a.ts",
			"/srv/build box/../build box/checkout/src/a.ts",
			"/workspace/../srv/build box/checkout/src/a.ts",
		],
	},
	{
		...ON_DRIVE,
		platform: "win32",
		cwd: "D:\\work",
		spellings: [
			String.raw`D:\other\..\build box\checkout\src\a.ts`,
			String.raw`D:\build box\other\..\checkout\src\a.ts`,
			String.raw`D:/build box/checkout\src\a.ts`,
			String.raw`\build box\checkout\src\a.ts`,
		],
	},
	{
		...ON_SHARE,
		platform: "win32",
		cwd: "C:\\work",
		// The server and the share are one name to resolve: `..` cannot climb above them.
		spellings: [
			String.raw`\\nas\build box\other\..\checkout\src\a.ts`,
			String.raw`\\nas\build box\checkout\..\checkout\src\a.ts`,
			String.raw`//nas/build box/checkout\src\a.ts`,
		],
	},
];

describe("a field that is one path", () => {
	describe.each(FIELD_ROOTS)("on $kind", ({ platform, cwd, workspace, additional, spellings }) => {
		const below = (root: string, ...names: string[]) => [root, ...names].join(platform === "posix" ? "/" : "\\");
		const redacted = (path: string) =>
			createIrohRemoteProjectionSanitizer({
				workspacePath: workspace,
				additionalRedactedPaths: [additional],
			}).sanitizeValue({ path });

		beforeEach(() => {
			rules.platform = platform;
			vi.spyOn(process, "cwd").mockReturnValue(cwd);
		});

		afterEach(() => {
			rules.platform = "posix";
			vi.restoreAllMocks();
		});

		it.each([below(workspace, "src", "a.ts"), below(additional, "src", "a.ts"), ...spellings])(
			"is resolved below the root that holds it: %s",
			(path) => {
				expect(redacted(path)).toEqual({ path: "/workspace/src/a.ts" });
			},
		);

		it("stays below a sibling whose name starts with the root's", () => {
			const path = below(`${additional}-old`, "src", "a.ts");
			expect(redacted(path)).toEqual({ path });
		});

		it.each([
			[["sessions", "project", "session.jsonl"], "[redacted session file]"],
			[["volt-bash-deadbeef.log"], "[redacted bash output path]"],
			[["Volt-session-1.html"], "[redacted export path]"],
		])("is a placeholder for a file of the host's own: %j", (names, placeholder) => {
			expect(redacted(below(additional, ...names))).toEqual({ path: placeholder });
		});

		it("is text when it holds a second path", () => {
			const paths = ["a.ts", "b.ts"].map((name) => below(additional, "src", name)).join("\n");
			expect(redacted(paths)).toEqual({ path: "/workspace/src/a.ts\n/workspace/src/b.ts" });
		});
	});

	it("stays when it is a remote path already, also below a root", () => {
		const { sanitizeValue } = createIrohRemoteProjectionSanitizer({
			remoteWorkspacePath: "/workspace/pkg",
			workspacePath: WORKSPACE,
			additionalRedactedPaths: ["/workspace"],
		});
		expect(sanitizeValue({ path: "/workspace/pkg/a.ts" })).toEqual({ path: "/workspace/pkg/a.ts" });
	});

	it("keeps a folder below the root that has the root's name", () => {
		const { sanitizeValue } = createIrohRemoteProjectionSanitizer({
			workspacePath: WORKSPACE,
			additionalRedactedPaths: ["/app"],
		});
		expect(sanitizeValue({ path: "/app/app/a.ts" })).toEqual({ path: "/workspace/app/a.ts" });
	});
});
