/**
 * How a redacted root is found in text (#1529): by its names, with any run of
 * slashes and backslashes between them (#1551). However JSON text spells a path
 * below a root, a paired phone reads every value as it was, with `/workspace`
 * for the root and what follows it as the host wrote it (#1553). A path in text
 * that reaches a root through `.` or `..`, or on Windows without its drive, is
 * resolved only as far as that takes. A field that is one path (#1552) is
 * resolved whole, below whichever root holds it, and has forward slashes.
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

/** Runs the tests of a group by the path rules of `platform`, in the working directory `cwd`. */
function useRules(platform: "posix" | "win32", cwd: string): void {
	beforeEach(() => {
		rules.platform = platform;
		vi.spyOn(process, "cwd").mockReturnValue(cwd);
	});

	afterEach(() => {
		rules.platform = "posix";
		vi.restoreAllMocks();
	});
}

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

/** `value` as JSON text one, two and three deep, with every `/` as it is. */
const jsonOneToThreeDeep = (value: string): string[] => [1, 2, 3].map((depth) => written(value, Array(depth).fill([])));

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
	// After a path, each starts the next one directly after a line break or a tab that itself directly follows a path.
	"\t",
	"\n",
	`\t${String.raw`C:\other\b.ts`}\n`,
];
const filler = fc.constantFrom(...FILLERS);

/** Names below a root, "café" both composed and decomposed. An empty one at the end leaves a separator there. */
const namesFrom = (...names: string[]): fc.Arbitrary<string[]> =>
	fc
		.tuple(
			fc.array(fc.constantFrom("src", "a.ts", "two words", "caf\u00e9", "cafe\u0301", ...names), { maxLength: 3 }),
			fc.constantFrom([], [""]),
		)
		.map((parts) => parts.flat());

const path = fc.tuple(
	fc.constantFrom(...ROOTS),
	namesFrom(String.raw`back\slash`).map((names) => names.map((name) => `/${name}`).join("")),
);

/** Up to three paths with text between them, each root a piece of its own. */
const piecesOf = (path: fc.Arbitrary<string[]>): fc.Arbitrary<string[]> =>
	fc
		.tuple(
			fc.option(filler, { nil: "" }),
			path,
			fc.array(fc.tuple(filler, path), { maxLength: 2 }),
			fc.option(filler, { nil: "" }),
		)
		.map(([before, first, more, after]) => [before, ...first, ...more.flat(2), after]);

/** The most slashes a path can hold: four in a root, a network share's, three below it, and one at its end. */
const PATH_SLASHES = 8;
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

	it("is nothing in text when the workspace is the file system's root, and holds every field", () => {
		const { sanitizeText, sanitizeValue } = createIrohRemoteProjectionSanitizer({ workspacePath: "/" });
		for (const value of [
			"either / or",
			"see /etc/hosts and /var/log/x.txt",
			"/etc/../var/log/./x.txt\n../y /srv/sessions/a.jsonl",
		]) {
			for (const text of [value, ...jsonOneToThreeDeep(value)]) expect(sanitizeText(text)).toBe(text);
		}
		expect(sanitizeValue({ path: "/etc/hosts" })).toEqual({ path: "/workspace/etc/hosts" });
	});

	it("is replaced when one of its names is composed and another decomposed", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "/home/jos\u00e9/caf\u00e9" });
		expect(sanitizeText("see /home/jose\u0301/caf\u00e9/a.ts")).toBe("see /workspace/a.ts");
		expect(sanitizeText("see /home/jos\u00e9/cafe\u0301/a.ts")).toBe("see /workspace/a.ts");
	});

	// One name with a composed and a decomposed accent, and one with a letter that is half composed, as a keyboard types it.
	it.each(["/srv/caf\u00e9-de\u0301mo", "/home/vi\u00ea\u0323t/repo"])(
		"is replaced as it is spelled itself, composed and decomposed when one name is neither: %s",
		(root) => {
			for (const options of [
				{ workspacePath: root },
				{ workspacePath: WORKSPACE, additionalRedactedPaths: [root] },
			]) {
				const { sanitizeText } = createIrohRemoteProjectionSanitizer(options);
				const texts = [root, root.normalize("NFC"), root.normalize("NFD")].map((path) => `see ${path}/src/a.ts`);
				expect(new Set(texts).size).toBe(3);
				expect(texts.map(sanitizeText)).toEqual(Array(3).fill("see /workspace/src/a.ts"));
			}
		},
	);

	it("is replaced whole below another root that decomposed letters make longer", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({
			workspacePath: "/srv/e\u0301e\u0301e\u0301",
			additionalRedactedPaths: ["/srv/\u00e9\u00e9\u00e9/x"],
		});
		expect(sanitizeText("see /srv/\u00e9\u00e9\u00e9/x/a.ts")).toBe("see /workspace/a.ts");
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

	it("is looked for in linear time in a path of many names", () => {
		expectLinearInNames(sanitizer.sanitizeText, PARENT_CHECKOUT, "/");
	});
});

/** Redacts paths of very many names below `root`: with `..` near the end, and with names that all end in dots. */
function expectLinearInNames(sanitizeText: (text: string) => string, root: string, separator: string): void {
	const names = `${separator}n`.repeat(100_000);
	const dotted = `${separator}n..`.repeat(50_000);
	const end = `${separator}a.ts`;
	const redacted = (text: string) =>
		sanitizeText(text)
			.replace(dotted, "[dotted]")
			.replace(/(?:\/n){100000}/, "[names]");
	expect(redacted(`${root}${names}${separator}other${separator}..${end}`)).toBe(`/workspace[names]${end}`);
	expect(redacted(`${root}${dotted}${separator}..${end}`)).toBe(`/workspace[dotted]${separator}..${end}`);
}

interface WindowsRoots {
	readonly kind: string;
	/** The working directory: a Windows path without its drive is on this one's. */
	readonly cwd: string;
	readonly workspace: string;
	readonly additional: string;
}

const sanitizerFor = ({ workspace, additional }: Pick<WindowsRoots, "workspace" | "additional">) =>
	createIrohRemoteProjectionSanitizer({ workspacePath: workspace, additionalRedactedPaths: [additional] });

const ON_DRIVE: WindowsRoots = {
	kind: "a drive",
	cwd: String.raw`C:\work`,
	workspace: String.raw`D:\jörg\my repo`,
	additional: String.raw`D:\build box\checkout`,
};
const ON_WORKING_DRIVE: WindowsRoots = {
	...ON_DRIVE,
	kind: "the working directory's drive",
	cwd: String.raw`D:\work`,
};
const ON_SHARE: WindowsRoots = {
	kind: "a network share",
	cwd: String.raw`C:\work`,
	workspace: String.raw`\\nas\jörg\my repo`,
	additional: String.raw`\\nas\build box\checkout`,
};

/** A path below a root, with each separator a `\` or a `/`. The root is a piece of its own. */
const windowsPath = ({ workspace, additional }: WindowsRoots): fc.Arbitrary<string[]> =>
	fc
		.tuple(
			fc.constantFrom(workspace, additional),
			namesFrom(),
			fc.array(fc.boolean(), { minLength: PATH_SLASHES, maxLength: PATH_SLASHES }),
		)
		.map(([root, names, forward]) => {
			const path = swapped([root, ...names].join("\\"), "\\", "/", forward);
			return [path.slice(0, root.length), path.slice(root.length)];
		});

describe("a redacted root in text on Windows", () => {
	useRules("win32", String.raw`C:\work`);

	describe.each([ON_DRIVE, ON_WORKING_DRIVE, ON_SHARE])("on $kind", (roots) => {
		useRules("win32", roots.cwd);

		it("is replaced however its path is written, and every value stays otherwise as it was", () => {
			const sanitizer = sanitizerFor(roots);
			const isRoot = (piece: string) => [roots.workspace, roots.additional].includes(piece.replaceAll("/", "\\"));
			const names = `${roots.workspace}\\${roots.additional}`.toLowerCase().split(/\\+/).filter(Boolean);
			fc.assert(
				fc.property(piecesOf(windowsPath(roots)), depths, (pieces, depths) => {
					const redacted = sanitizer.sanitizeText(written(pieces.join(""), depths));
					expect(
						names.filter((name) => redacted.toLowerCase().includes(name)),
						redacted,
					).toEqual([]);
					expect(parsed(redacted, depths.length)).toBe(
						pieces.map((piece) => (isRoot(piece) ? "/workspace" : piece)).join(""),
					);
				}),
				{ numRuns: 2_000 },
			);
		});

		it("is not a sibling whose name starts with its", () => {
			const { sanitizeText } = sanitizerFor(roots);
			for (const text of plainAndJson(String.raw`see ${roots.workspace}-old\src\a.ts`)) {
				expect(sanitizeText(text)).toBe(text);
			}
		});

		it.each(["/", "\\"])("is looked for in linear time after a long run of %s", (separator) => {
			const sanitizer = sanitizerFor(roots);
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

		it("is looked for in linear time in a path of many names", () => {
			expectLinearInNames(sanitizerFor(roots).sanitizeText, roots.additional, "\\");
		});
	});

	it.each([
		["a folder on a drive", ON_DRIVE.workspace, "D:/jörg/my repo/src/a.ts"],
		["a folder on a network share", ON_SHARE.workspace, "//nas/jörg/my repo/src/a.ts"],
		["a drive", "D:\\", "D:/src/a.ts"],
	])("is replaced in JSON that escapes the slashes of its path, for %s", (_name, workspacePath, path) => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath });
		for (const depth of [1, 2, 3]) {
			const text = written(`built\n${path}`, Array(depth).fill(Array(100).fill(true)));
			expect(parsed(sanitizeText(text), depth), text).toBe("built\n/workspace/src/a.ts");
		}
	});

	it("leaves the line breaks around it in JSON when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		for (const [index, text] of jsonOneToThreeDeep("built\nD:\\\nnext").entries()) {
			expect(parsed(sanitizeText(text), index + 1), text).toBe("built\n/workspace\\\nnext");
		}
	});

	it("is replaced directly after a line break that JSON spells by its code when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		let text = JSON.stringify("built\nD:\\src\\a.ts").replace(String.raw`\n`, String.raw`\u000a`);
		for (const depth of [1, 2, 3]) {
			expect(parsed(sanitizeText(text), depth), text).toBe("built\n/workspace\\src\\a.ts");
			text = JSON.stringify(text);
		}
	});

	it("is not the end of a longer word when it is a drive", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		expect(sanitizeText("id:/x")).toBe("id:/x");
	});

	it("is replaced where a longer root directly follows it", () => {
		const { sanitizeText } = sanitizerFor(ON_DRIVE);
		expect(sanitizeText(String.raw`a.ts${ON_DRIVE.workspace}${ON_DRIVE.additional}\src`)).toBe(
			String.raw`a.ts/workspace/workspace\src`,
		);
	});

	it("is not a lone slash when it is the working directory's drive", () => {
		vi.spyOn(process, "cwd").mockReturnValue(String.raw`D:\work`);
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\" });
		expect(sanitizeText("either / or")).toBe("either / or");
	});

	it("is replaced in a path without its drive only when the working directory is on that drive", () => {
		const { sanitizeText } = sanitizerFor(ON_DRIVE);
		const text = String.raw`see /build box/checkout\src\a.ts`;
		expect(sanitizeText(text)).toBe(text);
		vi.spyOn(process, "cwd").mockReturnValue(String.raw`D:\work`);
		expect(sanitizeText(text)).toBe(String.raw`see /workspace\src\a.ts`);
	});

	it.each([
		["msbuild /p:OutDir=D:\\build box\\checkout\\bin", "msbuild /p:OutDir=/workspace\\bin"],
		["GET /api/files?path=D:\\build box\\checkout\\a.ts", "GET /api/files?path=/workspace\\a.ts"],
		["error:/build box/checkout/src", "error:/workspace/src"],
		["built\nD:/build box/checkout/src/a.ts", "built\n/workspace/src/a.ts"],
		["built\nD:/jörg/my repo/src/a.ts", "built\n/workspace/src/a.ts"],
	])("is replaced without a drive added to the text around it: %j", (value, expected) => {
		vi.spyOn(process, "cwd").mockReturnValue(String.raw`D:\work`);
		const { sanitizeText } = sanitizerFor(ON_DRIVE);
		for (const [depth, text] of [value, ...jsonOneToThreeDeep(value)].entries()) {
			expect(parsed(sanitizeText(text), depth), text).toBe(expected);
		}
	});

	it("keeps the workspace's own session file when text is redacted twice", () => {
		const { sanitizeText } = sanitizerFor(ON_DRIVE);
		const once = sanitizeText(String.raw`see ${ON_DRIVE.workspace}\sessions\a.jsonl`);
		expect(once).toBe(String.raw`see /workspace\sessions\a.jsonl`);
		expect(sanitizeText(once)).toBe(once);
	});
});

interface PathRoots extends WindowsRoots {
	readonly platform: "posix" | "win32";
	/** Further ways to write src/a.ts below the additional root. */
	readonly spellings: readonly string[];
}

const PATH_ROOTS: readonly PathRoots[] = [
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
		...ON_WORKING_DRIVE,
		platform: "win32",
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
		// The server and the share are one name to resolve: `..` cannot climb above them.
		spellings: [
			String.raw`\\nas\build box\other\..\checkout\src\a.ts`,
			String.raw`\\nas\build box\checkout\..\checkout\src\a.ts`,
			String.raw`//nas/build box/checkout\src\a.ts`,
		],
	},
];

describe("a path in text with . and ..", () => {
	/** src/a.ts below `root`, with `.` or `..` before, between and after its names. No `..` climbs above a share. */
	const withDots = (root: string, separator: string): string[] => {
		const start = root.match(/^(?:\\\\[^\\]+\\[^\\]+|[A-Z]:)/)?.[0] ?? "";
		const names = [...root.slice(start.length).split(separator).slice(1), "src", "a.ts"];
		return names
			.slice(0, -1)
			.flatMap((_, index) =>
				[["."], ["other", ".."]].map((dots) =>
					[start, ...names.slice(0, index), ...dots, ...names.slice(index)].join(separator),
				),
			);
	};

	describe.each(PATH_ROOTS)("on $kind", ({ kind, platform, cwd, workspace, additional }) => {
		useRules(platform, cwd);
		const separator = platform === "posix" ? "/" : "\\";
		const sanitizeText = (text: string) => sanitizerFor({ workspace, additional }).sanitizeText(text);
		const onShare = kind === ON_SHARE.kind;

		it.each([...withDots(workspace, separator), ...withDots(additional, separator)])(
			"is redacted, and what follows stays: %s",
			(path) => {
				const after = String.raw`matched \d+\s`;
				const value = `see ${path}\n${after}`;
				// An escaped share path is not resolved.
				for (const [depth, text] of [value, ...(onShare ? [] : jsonOneToThreeDeep(value))].entries()) {
					expect(parsed(sanitizeText(text), depth), text).toBe(
						`see ${["/workspace", "src", "a.ts"].join(separator)}\n${after}`,
					);
				}
			},
		);

		it.runIf(!onShare)("stays as written when it is relative and follows a path below a root", () => {
			const modules = ["node_modules", ["..", "..", "node_modules"].join(separator)].join(" ");
			const direct = [additional, modules].join(separator);
			const start = additional.slice(0, additional.indexOf(separator, 1));
			for (const [value, expected] of [
				[direct, ["/workspace", modules].join(separator)],
				[direct.replace(start, [start, "other", ".."].join(separator)), ["/workspace", modules].join(separator)],
				[`${[additional, "a"].join(separator)}\n../../b`, `${["/workspace", "a"].join(separator)}\n../../b`],
			] as const) {
				for (const [depth, text] of [`ln -s ${value}`, ...jsonOneToThreeDeep(`ln -s ${value}`)].entries()) {
					expect(parsed(sanitizeText(text), depth), text).toBe(`ln -s ${expected}`);
				}
			}
		});
	});
});

describe("a field that is one path", () => {
	describe.each(PATH_ROOTS)("on $kind", ({ platform, cwd, workspace, additional, spellings }) => {
		const below = (root: string, ...names: string[]) => [root, ...names].join(platform === "posix" ? "/" : "\\");
		const redacted = (path: string) => sanitizerFor({ workspace, additional }).sanitizeValue({ path });

		useRules(platform, cwd);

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
			const expected = ["a.ts", "b.ts"].map((name) => below("/workspace", "src", name)).join("\n");
			expect(redacted(paths)).toEqual({ path: expected });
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
