/**
 * How a redacted root is found in text (#1529). The text is read once, as it is
 * meant (#1579): whichever separators (#1551), letters, quotes and escapes of a
 * shell, JSON or a URL spell a path below a root, a paired phone reads
 * `/workspace` for the root, and every other value as it was (#1553). What
 * follows the root stays as the host wrote it, `.` and `..` included. A field
 * that is one path (#1552) is resolved whole, below whichever root holds it,
 * and has forward slashes. A root without folder names, `/` or `D:\`, is
 * replaced in such a field only.
 */

import type * as Fs from "node:fs";
import type * as Path from "node:path";
import type { AssistantMessage } from "@hansjm10/volt-ai";
import {
	emptyLiveFold,
	foldLiveFrame,
	type LiveFoldState,
	type LiveItem,
	REMOTE_CAPABILITIES,
} from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remoteProfile } from "../src/core/protocol/profiles.ts";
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
const piecesOf = <Piece>(path: fc.Arbitrary<Piece[]>): fc.Arbitrary<Array<Piece | string>> =>
	fc
		.tuple(
			fc.option(filler, { nil: "" }),
			path,
			fc.array(fc.tuple(filler, path), { maxLength: 2 }),
			fc.option(filler, { nil: "" }),
		)
		.map(([before, first, more, after]) => [
			before,
			...first,
			...more.flatMap(([between, path]) => [between, ...path]),
			after,
		]);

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

	it.each([
		["/", "/workspace/src"],
		// A backslash is part of a name.
		["\\", "/home[run]josé/my repo/src"],
	])("is looked for in linear time after a long run of %s", (separator, expected) => {
		const run = separator.repeat(200_000);
		// The run by a short name, so that a failure does not print it.
		const redacted = (text: string) => sanitizer.sanitizeText(text).replace(run, "[run]");
		const redactedCut = (text: string) => sanitizer.sanitizeCutText(text).replace(run, "[run]");
		expect(redacted(`/home${run}josé/my repo/src`)).toBe(expected);
		expect(redactedCut(`/home${run}josé/my repo/src…`)).toBe(`${expected}…`);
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
	const redacted = (text: string) => sanitizeText(text).replace(dotted, "[dotted]").replace(names, "[names]");
	const detour = `${separator}other${separator}..`;
	expect(redacted(`${root}${names}${detour}${end}`)).toBe(`/workspace[names]${detour}${end}`);
	expect(redacted(`${root}${dotted}${separator}..${end}`)).toBe(`/workspace[dotted]${separator}..${end}`);
}

/** How long this thread works on `work`: a clock would also count what else the computer did, and more so in a longer run. */
function processorMilliseconds(work: () => void): number {
	const before = process.threadCpuUsage();
	work();
	const { user, system } = process.threadCpuUsage(before);
	return (user + system) / 1_000;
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
	])("is replaced in JSON that escapes the slashes of its path, for %s", (_name, workspacePath, path) => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath });
		for (const depth of [1, 2, 3]) {
			const text = written(`built\n${path}`, Array(depth).fill(Array(100).fill(true)));
			expect(parsed(sanitizeText(text), depth), text).toBe("built\n/workspace/src/a.ts");
		}
	});

	it("is replaced directly after a line break that JSON spells by its code", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "D:\\repo" });
		let text = JSON.stringify("built\nD:\\repo\\src\\a.ts").replace(String.raw`\n`, String.raw`\u000a`);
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

	it("is found in under a second past a .. on a share whose name very many backslashes follow", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: String.raw`\\nas\team\repo` });
		const text = String.raw`\\nas${"\\".repeat(100_000)}team\repo\src\..\file`;
		const time = processorMilliseconds(() => {
			expect(sanitizeText(text)).toBe(String.raw`/workspace\src\..\file`);
		});
		expect(time).toBeLessThan(1_000);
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
	/**
	 * src/a.ts below `root`, with `.` or `..` before, between and after its names, and what follows the root as it is
	 * written. No `..` climbs above a share.
	 */
	const withDots = (root: string, separator: string): Array<[path: string, after: string]> => {
		const start = root.match(/^(?:\\\\[^\\]+\\[^\\]+|[A-Z]:)/)?.[0] ?? "";
		const names = [...root.slice(start.length).split(separator).slice(1), "src", "a.ts"];
		const below = names.length - 2;
		return names
			.slice(0, -1)
			.flatMap((_, index) =>
				[["."], ["other", ".."]].map((dots): [string, string] => [
					[start, ...names.slice(0, index), ...dots, ...names.slice(index)].join(separator),
					[...(index === below ? dots : []), "src", "a.ts"].join(separator),
				]),
			);
	};

	describe.each(PATH_ROOTS)("on $kind", ({ platform, cwd, workspace, additional }) => {
		useRules(platform, cwd);
		const separator = platform === "posix" ? "/" : "\\";
		const sanitizeText = (text: string) => sanitizerFor({ workspace, additional }).sanitizeText(text);

		it.each([...withDots(workspace, separator), ...withDots(additional, separator)])(
			"is redacted, and what follows stays: %s",
			(path, below) => {
				const after = String.raw`matched \d+\s`;
				const value = `see ${path}\n${after}`;
				for (const [depth, text] of [value, ...jsonOneToThreeDeep(value)].entries()) {
					expect(parsed(sanitizeText(text), depth), text).toBe(
						`see ${["/workspace", below].join(separator)}\n${after}`,
					);
				}
			},
		);

		it("stays as written when it is relative and follows a path below a root", () => {
			const modules = ["node_modules", ["..", "..", "node_modules"].join(separator)].join(" ");
			const direct = [additional, modules].join(separator);
			const start = additional.slice(0, additional.lastIndexOf(separator));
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

interface SpelledRoots {
	readonly kind: string;
	readonly platform: "posix" | "win32";
	readonly cwd: string;
	/** What is before the folder names of every root: nothing, a drive or a share. */
	readonly start: string;
	/** How else text names that start, where the process runs. */
	readonly otherStarts: readonly string[];
}

/** The folder names of the workspace, of a root inside it, and of another one. */
const WORKSPACE_NAMES = ["Users", "Jos\u00e9e", "My Project"];
const ROOT_NAMES = [
	WORKSPACE_NAMES,
	[...WORKSPACE_NAMES, ".volt", "worktrees"],
	["srv", "vi\u00ea\u0323t", "Bob's app"],
];
/** Parts of them that no other text here has. */
const READABLE = ["users", "jose", "project", "worktrees", "srv", "vie", "bob", "nas", "team"];

const SPELLED_ROOTS: readonly SpelledRoots[] = [
	{ kind: "macOS and Linux", platform: "posix", cwd: "/work", start: "", otherStarts: [] },
	{
		kind: "a Windows drive",
		platform: "win32",
		cwd: String.raw`D:\work`,
		start: "D:",
		// As Git Bash, WSL and Cygwin name it, and without it.
		otherStarts: ["/d", "/mnt/d", "/cygdrive/d", ""],
	},
	{
		kind: "a network share",
		platform: "win32",
		cwd: String.raw`\\nas\team\work`,
		start: String.raw`\\nas\team`,
		otherStarts: ["//nas/team", ""],
	},
];

const spelledSanitizer = ({ platform, start }: SpelledRoots) => {
	const [workspacePath, ...additionalRedactedPaths] = ROOT_NAMES.map((names) =>
		[start, ...names].join(platform === "win32" ? "\\" : "/"),
	);
	return { workspacePath, additionalRedactedPaths };
};

/** A path below a root in text: what is before the root, the root, and what is after it. */
type SpelledPath = [before: string, root: { readonly spelled: string }, after: string];

const toCodes = (text: string, from: number, flags: readonly boolean[]): string =>
	text.replace(/./gs, (unit, index: number) =>
		index >= from && flags[index % flags.length] ? `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}` : unit,
	);

/** How each style writes a name, and what is around the whole path. */
const STYLES = {
	bare: { name: (name: string) => name, around: ["", ""] },
	"a shell's backslashes": { name: (name: string) => name.replace(/[ ']/g, "\\$&"), around: ["", ""] },
	"single quotes": { name: (name: string) => name.replaceAll("'", String.raw`'\''`), around: ["'", "'"] },
	"double quotes": { name: (name: string) => name, around: ['"', '"'] },
	"partial quotes": { name: (name: string) => name.replace(/^(.)(.+)$/su, '$1"$2"'), around: ["", ""] },
	codes: { name: (name: string) => name, around: ["", ""] },
	"a file: link": { name: encodeURIComponent, around: ["", ""] },
} as const;

/** A path below one of the roots, however it may be written, with detours that a later `..` leaves again or without. */
const spelledPath = (roots: SpelledRoots, detours: boolean): fc.Arbitrary<SpelledPath> => {
	const windows = roots.platform === "win32";
	const flags = fc.array(fc.boolean(), { minLength: 16, maxLength: 16 });
	return fc
		.record({
			names: fc.constantFrom(...ROOT_NAMES),
			below: namesFrom(),
			style: fc.constantFrom(...(Object.keys(STYLES) as Array<keyof typeof STYLES>)),
			start: fc.constantFrom(roots.start, ...roots.otherStarts),
			letters: fc.array(fc.nat({ max: 2 }), { minLength: 5, maxLength: 5 }),
			dots: fc.array(fc.constantFrom([], ["."], ["other dir", ".."]), { minLength: 6, maxLength: 6 }),
			backslashes: flags,
			upper: flags,
			coded: flags,
		})
		.map(({ names, below, style, start, letters, dots, backslashes, upper, coded }) => {
			const link = style === "a file: link";
			// In a shell, a backslash separates nothing.
			const slashesOnly = !windows || link || style === "a shell's backslashes";
			let separators = 0;
			const separator = () => (!slashesOnly && backslashes[separators++ % 16] ? "\\" : "/");
			const { name: styled, around } = STYLES[style];
			const joined = (names: readonly string[]) =>
				names.map((name) => separator() + (/^\.{1,2}$/.test(name) ? name : styled(name))).join("");
			const spelledNames = names.map((name, index) => {
				const form = [name, name.normalize("NFC"), name.normalize("NFD")][letters[index]];
				const cased = windows && upper[index] ? form.toUpperCase() : form;
				// On Windows a backslash before a code is a separator only as JSON doubles it.
				return style === "codes" ? toCodes(cased, windows ? 1 : 0, coded) : cased;
			});
			const detour = (index: number) => (detours ? dots[index] : []);
			const rootNames = joined(spelledNames.flatMap((name, index) => [...detour(index), name]));
			const linkStart = roots.start.replaceAll("\\", "/");
			const spelledStart = link ? linkStart : slashesOnly ? start.replaceAll("\\", "/") : start;
			const root = spelledStart + rootNames;
			// The last quote of a name is not the root's.
			const closing = style === "partial quotes" ? 1 : 0;
			const scheme = link ? (linkStart.startsWith("//") ? "file:" : `file://${linkStart && "/"}`) : "";
			return [
				scheme + around[0],
				{ spelled: root.slice(0, root.length - closing) },
				root.slice(root.length - closing) + joined([...detour(names.length), "src", ...below]) + around[1],
			];
		});
};

interface JsonText {
	/** Which `/` in turn are written `\/`. */
	readonly escaped: readonly boolean[];
	/** Whether every letter that is not ASCII is written `\u00e9`. */
	readonly ascii: boolean;
}

/** What JSON text one, two or three deep has for a part of a value, and the value. */
const jsonDepths = fc.array(
	fc.record({ escaped: fc.array(fc.boolean(), { minLength: 7, maxLength: 7 }), ascii: fc.boolean() }),
	{
		maxLength: 3,
	},
);
const inJson = (value: string, depths: readonly JsonText[]): string =>
	depths.reduce((text, { escaped, ascii }) => {
		let index = 0;
		const json = JSON.stringify(text)
			.slice(1, -1)
			.replaceAll("/", () => (escaped[index++ % escaped.length] ? String.raw`\/` : "/"));
		return ascii ? json.replace(/[^\0-\x7f]/g, (unit) => toCodes(unit, 0, [true])) : json;
	}, value);
const fromJson = (text: string, depth: number): string =>
	depth === 0 ? text : fromJson(JSON.parse(`"${text}"`) as string, depth - 1);

const readableIn = (text: string): string[] => {
	const letters = text.normalize("NFD").toLowerCase();
	return READABLE.filter((name) => letters.includes(name));
};

const live = (event: Extract<LiveItem, { type: "assistant_delta" }>["event"]): LiveItem => ({
	type: "assistant_delta",
	event,
});

/** A paired phone that is sent a message with one block as it streams: a text, or the arguments of a tool call. */
function streamingPhone(
	redaction: { workspacePath: string; additionalRedactedPaths: string[] },
	block: "text" | "call",
) {
	const redactor = remoteProfile({
		grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
		redaction,
	}).redactor();
	let state: LiveFoldState = emptyLiveFold(1);
	let seq = 0;
	const send = (...items: LiveItem[]): void => {
		seq += 1;
		const reset = seq === 1 ? { reset: true } : {};
		const frame = redactor.redact({ type: "live", subscriptionId: "s", basedOn: 1, seq, ...reset, items });
		if (frame?.type === "live") state = foldLiveFrame(state, frame);
	};
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	send({ type: "assistant_start", message });
	send(
		live(
			block === "text"
				? { type: "text_start", contentIndex: 0 }
				: { type: "toolcall_start", contentIndex: 0, id: "call-1", name: "bash" },
		),
	);
	return {
		delta: (text: string): void =>
			send(
				live(
					block === "text"
						? { type: "text_delta", contentIndex: 0, delta: text }
						: { type: "toolcall_delta", contentIndex: 0, argsTextDelta: text },
				),
			),
		held: (): string => {
			const content = state.assistant?.message.content[0];
			return (content?.type === "text" ? content.text : state.assistant?.argsText.get(0)) ?? "";
		},
	};
}

describe("a path below a root, however it is spelled", () => {
	describe.each(SPELLED_ROOTS)("on $kind", (roots) => {
		useRules(roots.platform, roots.cwd);

		it("shows no name of the root, plain and as JSON one to three deep, and stays otherwise as it was", () => {
			const { sanitizeText } = createIrohRemoteProjectionSanitizer(spelledSanitizer(roots));
			fc.assert(
				fc.property(piecesOf(spelledPath(roots, true)), jsonDepths, (pieces, depths) => {
					const value = pieces.map((piece) => (typeof piece === "string" ? piece : piece.spelled)).join("");
					const text = inJson(value, depths);
					const read = fromJson(sanitizeText(text), depths.length);
					expect(read, text).toBe(
						pieces.map((piece) => (typeof piece === "string" ? piece : "/workspace")).join(""),
					);
					expect(readableIn(read), text).toEqual([]);
				}),
				{ numRuns: 2_000 },
			);
		});

		it("shows no name above the workspace as a path field, alone or with a second path", () => {
			const { sanitizeValue } = createIrohRemoteProjectionSanitizer(spelledSanitizer(roots));
			const written = spelledPath(roots, true).map(([before, { spelled }, after]) => before + spelled + after);
			const second = fc.tuple(fc.constantFrom(" ", "\n", ", ", ",", ";", " --x=", ' "'), written);
			fc.assert(
				fc.property(written, fc.option(second, { nil: [] }), (first, more) => {
					const path = first + more.join("");
					// A field that is one path keeps the names of the root inside the workspace.
					const names = readableIn(JSON.stringify(sanitizeValue({ path })));
					expect(
						names.filter((name) => name !== "worktrees"),
						path,
					).toEqual([]);
				}),
				{ numRuns: 2_000 },
			);
		});

		it("shows no part of the root when it is cut at any position", () => {
			const { sanitizeCutText } = createIrohRemoteProjectionSanitizer(spelledSanitizer(roots));
			fc.assert(
				fc.property(
					filler,
					spelledPath(roots, false),
					jsonDepths,
					fc.constantFrom("…", String.raw`\u2026`),
					(text, [start, { spelled }, rest], depths, mark) => {
						const before = inJson(text + start, depths);
						const root = inJson(spelled, depths);
						const after = inJson(`${rest} ok`, depths);
						const whole = before + root + after;
						for (let kept = 0; kept <= whole.length; kept++) {
							const cut = whole.slice(0, kept);
							const redacted = sanitizeCutText(cut + mark);
							// What is left of an escape names nothing.
							const shown = redacted.replace(/\\*(?:…|u2026)$/, "").replace(/\\+$/, "");
							expect(redacted, cut).toMatch(/(?:…|\\u2026)$/);
							if (kept <= before.length) {
								expect(cut.startsWith(shown), `${cut} reads ${shown}`).toBe(true);
							} else if (kept < before.length + root.length) {
								// What is before the root may begin one itself: `//` in `file:///D:`, or the `\\n` of a line break.
								if (before.startsWith(shown))
									expect(before.slice(shown.length), cut).toMatch(/^[\\/]*\w?[\\"']*$/);
								else expect(shown, cut).toBe(`${before}/workspace`);
							} else {
								// It may go on to the root inside the workspace.
								const next = shown === before ? "" : shown.slice(before.length + "/workspace".length);
								expect([before, `${before}/workspace${next}`], cut).toContain(shown);
								expect(after.startsWith(next), `${cut} reads ${shown}`).toBe(true);
							}
						}
					},
				),
				{ numRuns: 150 },
			);
		});

		it.each(["text", "call"] as const)(
			"shows no part of the root while a %s streams, and goes on after it",
			(block) => {
				fc.assert(
					fc.property(
						piecesOf(spelledPath(roots, false)),
						fc.array(fc.record({ escaped: fc.constant([false]), ascii: fc.boolean() }), {
							minLength: block === "call" ? 1 : 0,
							maxLength: 3,
						}),
						fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 20 }),
						(pieces, depths, sizes) => {
							const around = (value: string) => `{"command": "${value}", "timeout": 5} done`;
							const text = around(
								inJson(
									pieces.map((piece) => (typeof piece === "string" ? piece : piece.spelled)).join(""),
									depths,
								),
							);
							const redacted = around(
								pieces
									.map((piece) => (typeof piece === "string" ? inJson(piece, depths) : "/workspace"))
									.join(""),
							);
							const phone = streamingPhone(spelledSanitizer(roots), block);
							for (let from = 0, index = 0; from < text.length; index++) {
								const to = from + sizes[index % sizes.length];
								phone.delta(text.slice(from, to));
								from = to;
								expect(redacted.startsWith(phone.held()), `${text.slice(0, to)} reads ${phone.held()}`).toBe(
									true,
								);
							}
							// The last word may still become a path.
							expect(phone.held().length, `${text} reads ${phone.held()}`).toBeGreaterThan(redacted.length - 6);
						},
					),
					{ numRuns: 200 },
				);
			},
		);
	});
});

interface Example {
	readonly platform: "posix" | "win32";
	/** The working directory. */
	readonly cwd?: string;
	/** The workspace, and further roots. */
	readonly roots: readonly [string, ...string[]];
	/** Texts and what a phone reads, or only a text that stays as it is. */
	readonly texts?: ReadonlyArray<readonly [text: string, read?: string]>;
	readonly fields?: ReadonlyArray<readonly [path: string, read: string]>;
}

const REPO = "/Users/bob/repo";
const SPACED = "/Users/bob/My Project";
const WINDOWS_REPO = String.raw`C:\Users\bob\repo`;
const WORKTREES = String.raw`D:\Users\J.D. Smith\.volt\agent\worktrees`;
/** Text that holds a slash and no path. */
const SLASHES_ONLY = ["/** Note */", "// note", "Use /help", "<b>x</b>", "GET /api/users"].map(
	(text) => [text] as const,
);

const EXAMPLES: Readonly<Record<string, readonly Example[]>> = {
	"keeps a line break and a second path after a path, and the dots after a root": [
		{
			platform: "win32",
			roots: [String.raw`D:\repo`],
			texts: [["C:\\tools\\file\nD:\\repo\\.\\b", "C:\\tools\\file\n/workspace\\.\\b"]],
		},
		{
			platform: "win32",
			roots: [String.raw`D:\checkout`, String.raw`\\nas\share\project`],
			texts: [["D:\\checkout\\a\n\\\\nas\\share\\project\\.\\b", "/workspace\\a\n/workspace\\.\\b"]],
		},
	],
	"replaces a root directly after another, and one that a folder ending in a dot leads to": [
		{
			platform: "win32",
			roots: [String.raw`D:\repo`],
			texts: [[String.raw`D:\repoD:\repo\f`, String.raw`/workspace/workspace\f`]],
		},
		{
			platform: "posix",
			roots: ["/home/alice/project"],
			texts: [["/home/alice/tmp./../project/src", "/workspace/src"]],
		},
	],
	"keeps a relative path that follows one below a root": [
		{
			platform: "posix",
			roots: [WORKSPACE, "/Users/me/repo"],
			texts: [
				[
					"ln -s /Users/me/repo/node_modules ../../node_modules",
					"ln -s /workspace/node_modules ../../node_modules",
				],
			],
		},
	],
	"keeps a relative path in the command after another": [
		{
			platform: "posix",
			roots: ["/srv/checkout"],
			texts: [" && ", " || ", " | ", "; "].map((then) => [`cd /srv/other${then}cat build/../checkout/src`] as const),
		},
	],
	"finds a name in upper case on Windows, also one whose last letter has two lower cases": [
		{
			platform: "win32",
			roots: [String.raw`D:\Users\Νίκος\repo`],
			texts: [
				[String.raw`cd D:\USERS\ΝΊΚΟΣ\REPO\src`, String.raw`cd /workspace\src`],
				[String.raw`cd D:\Users\Νίκος\repo\src`, String.raw`cd /workspace\src`],
			],
		},
	],
	"reads what a shell escapes and quotes": [
		{
			platform: "posix",
			roots: [SPACED, "/Users/bob/Bob's app/checkout"],
			texts: [
				[String.raw`cd /Users/bob/My\ Project/src`, "cd /workspace/src"],
				["cd '/Users/bob/My Project/src'", "cd '/workspace/src'"],
				['cd /Users/bob/"My Project"/src', 'cd /workspace"/src'],
				[String.raw`cd '/Users/bob/Bob'\''s app/checkout'`, "cd '/workspace'"],
			],
		},
		{
			platform: "win32",
			roots: [String.raw`C:\Users\bob\My Project`, String.raw`C:\Users\bob\Bob's app\checkout`],
			texts: [
				[String.raw`cd /c/Users/bob/My\ Project/src`, "cd /workspace/src"],
				["cd '/c/Users/bob/My Project/src'", "cd '/workspace/src'"],
				['cd /c/Users/bob/"My Project"/src', 'cd /workspace"/src'],
				[String.raw`cd '/c/Users/bob/Bob'\''s app/checkout'`, "cd '/workspace'"],
				[String.raw`cd C:\Users\bob\"My Project"\src`, String.raw`cd /workspace"\src`],
				['open(r"/c/Users/bob/My Project/a")', 'open(r"/workspace/a")'],
			],
		},
	],
	"knows the names Git Bash, WSL and Cygwin have for a drive": [String.raw`C:\work`, String.raw`D:\work`].map(
		(cwd) => ({
			platform: "win32",
			cwd,
			roots: [WINDOWS_REPO],
			texts: [
				["/c/Users/bob/repo", "/workspace"],
				["/mnt/c/Users/bob/repo/a.ts", "/workspace/a.ts"],
				["/cygdrive/c/Users/bob/repo/a.ts", "/workspace/a.ts"],
				["/c/Users/bob/repo-old"],
				["/d/Users/bob/repo"],
				["D:/Users/bob/repo"],
			],
		}),
	),
	"is text when it holds a second path": [
		{
			platform: "posix",
			roots: [REPO],
			fields: [" ", "\n", ", ", ",", ";", " --x=", ' "'].flatMap((between) =>
				[
					["/Users/bob/repo/test", "/workspace/test"],
					["/Users/bob/other/../repo/test", "/workspace/test"],
					["file:///Users/bob/repo/test", "file:///workspace/test"],
				].map(([second, read]) => [`${REPO}/src${between}${second}`, `/workspace/src${between}${read}`] as const),
			),
		},
		{
			platform: "posix",
			roots: ["/worktrees/task", "/srv/checkout"],
			fields: [
				['/srv/checkout/a -I"/srv/checkout/include"', '/workspace/a -I"/workspace/include"'],
				["/srv/checkout/a -I'/srv/checkout/include'", "/workspace/a -I'/workspace/include'"],
			],
		},
	],
	"is one path otherwise, resolved below the root that holds it": [
		{
			platform: "posix",
			roots: ["/app"],
			fields: [["/app/app/(group)/[id]/my page/a.ts", "/workspace/app/(group)/[id]/my page/a.ts"]],
		},
		{
			platform: "posix",
			roots: ["/repo", "/repo/.agent/worktrees"],
			fields: [["/repo/tmp/../.agent/worktrees/pending", "/workspace/.agent/worktrees/pending"]],
		},
		{ platform: "win32", roots: [WINDOWS_REPO], fields: [["/c/Users/bob/x/../repo/a.ts", "/workspace/a.ts"]] },
		{
			platform: "win32",
			cwd: String.raw`C:\work`,
			roots: [String.raw`C:\c\repo`],
			fields: [["/c/repo/a.ts", "/workspace/a.ts"]],
		},
	],
	"takes no escape of JSON and no other backslash for a separator on macOS and Linux": [
		{ platform: "posix", roots: ["/tmp/nvim"], texts: [["cd /tmp\nvim file"]] },
	],
	"leaves text alone when the root has no folder names, and holds path fields below it": [
		{
			platform: "win32",
			cwd: "D:\\",
			roots: ["D:\\"],
			texts: [...SLASHES_ONLY, ["id:/x"], ["/d/x"], [String.raw`D:\src\a.ts`], ["built\nD:\\\nnext"]],
			fields: [
				[String.raw`D:\src\a.ts`, "/workspace/src/a.ts"],
				["/src/a.ts", "/workspace/src/a.ts"],
				["/d/src/a.ts", "/workspace/src/a.ts"],
			],
		},
		{ platform: "posix", roots: ["/"], texts: [...SLASHES_ONLY, ["/etc/hosts"]] },
		{
			platform: "win32",
			cwd: String.raw`\\nas\share`,
			roots: [String.raw`\\nas\share`],
			texts: [...SLASHES_ONLY, [String.raw`\\nas\share\src`, String.raw`/workspace\src`]],
		},
	],
	"finds a root whose folder names have dots and spaces, also below another": [
		[],
		["D:\\"],
		[String.raw`D:\Users`],
	].map((further) => ({
		platform: "win32",
		roots: [String.raw`E:\work`, WORKTREES, ...further],
		texts: [["see D:/Users/J.D. Smith/.volt/agent/worktrees/pending", "see /workspace/pending"]],
	})),
	"finds a drive letter after any character, and a path without one only where a path can start": [
		{
			platform: "win32",
			cwd: String.raw`D:\work`,
			roots: [String.raw`D:\repo`],
			texts: [
				[String.raw`cl /ID:\repo\include`, String.raw`cl /I/workspace\include`],
				["failed:/repo/foo", "faile/workspace/foo"],
				["error:/repo/foo", "error:/workspace/foo"],
				["https://repo/foo"],
				["src/repo/foo"],
			],
		},
	],
};

describe("a redacted root in the text and the path fields of a phone", () => {
	afterEach(() => {
		rules.platform = "posix";
		vi.restoreAllMocks();
	});

	it.each(Object.entries(EXAMPLES))("%s", (_name, examples) => {
		for (const { platform, cwd = "/work", roots, texts = [], fields = [] } of examples) {
			rules.platform = platform;
			vi.spyOn(process, "cwd").mockReturnValue(platform === "win32" && cwd === "/work" ? String.raw`E:\work` : cwd);
			const [workspacePath, ...additionalRedactedPaths] = roots;
			const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath, additionalRedactedPaths });
			for (const [value, read = value] of texts) {
				for (const [depth, text] of [value, ...jsonOneToThreeDeep(value)].entries()) {
					expect(parsed(sanitizer.sanitizeText(text), depth), text).toBe(read);
				}
			}
			for (const [path, read] of fields) expect(sanitizer.sanitizeValue({ path }), path).toEqual({ path: read });
		}
	});

	it.each([
		["posix", SPACED, `see '${SPACED}/sessions/a.jsonl'`, "see '/workspace/sessions/a.jsonl'"],
		["posix", SPACED, `see /Users/bob/"My Project"/sessions/a.jsonl`, `see /workspace"/sessions/a.jsonl`],
		["posix", SPACED, String.raw`see /Users/bob/My\ Project/sessions/a.jsonl`, "see /workspace/sessions/a.jsonl"],
		["posix", SPACED, `see ${SPACED}/../sessions/a.jsonl`, "see [redacted session file]"],
		["win32", WINDOWS_REPO, "see /c/Users/bob/repo/sessions/a.jsonl", "see /workspace/sessions/a.jsonl"],
		["win32", WINDOWS_REPO, "see /c/Users/bob/sessions/a.jsonl", "see [redacted session file]"],
		// A drive takes its slash with it.
		["win32", WINDOWS_REPO, "see C:/Users/bob/repo/sessions/a.jsonl", "see /workspace/sessions/a.jsonl"],
		[
			"win32",
			WINDOWS_REPO,
			String.raw`"\nC:/Users/bob/repo/sessions/a.jsonl"`,
			String.raw`"\n/workspace/sessions/a.jsonl"`,
		],
		["win32", WINDOWS_REPO, "see C:/other/sessions/a.jsonl", "see [redacted session file]"],
		["win32", WINDOWS_REPO, "see file:///C:/other/sessions/a.jsonl", "see [redacted session file]"],
		["win32", WINDOWS_REPO, "see C:/Users/bob/Temp/volt-bash-x.log", "see [redacted bash output path]"],
		["win32", WINDOWS_REPO, "see C:/Users/bob/Volt-session-1.html", "see [redacted export path]"],
		["win32", WINDOWS_REPO, "error:/tmp/volt-bash-x.log", "error:[redacted bash output path]"],
		["posix", REPO, '["~","~/logs/volt-bash-x.log"]', '["~","[redacted bash output path]"]'],
		["posix", REPO, '{"size":"~100","path":"logs/volt-bash-x.log"}', '{"size":"~100","path":"logs/volt-bash-x.log"}'],
		["posix", REPO, "see ~jordan/logs/volt-bash-x.log", "see [redacted bash output path]"],
		["posix", REPO, `see ${REPO}.old/sessions/agent/a.jsonl`, "see [redacted session file]"],
		["posix", REPO, "cd /srv && cat .volt/agent/sessions/x/a.jsonl", "cd /srv && cat .volt/agent/sessions/x/a.jsonl"],
		["posix", REPO, "cd /tmp && cat logs/volt-bash-x.log", "cd /tmp && cat logs/volt-bash-x.log"],
		["posix", REPO, "either / or logs/volt-bash-x.log", "either / or logs/volt-bash-x.log"],
	] as const)(
		"has a placeholder for the whole path of a host file, and none for a file of the workspace's own: %s, %s, %s",
		(platform, root, text, read) => {
			rules.platform = platform;
			vi.spyOn(process, "cwd").mockReturnValue(platform === "win32" ? String.raw`D:\work` : "/work");
			expect(createIrohRemoteProjectionSanitizer({ workspacePath: root }).sanitizeText(text)).toBe(read);
		},
	);

	it("keeps a backslash that is part of a folder's name on macOS and Linux", () => {
		const { sanitizeText } = createIrohRemoteProjectionSanitizer({ workspacePath: "/home/bob/repo" });
		expect(sanitizeText(String.raw`/home/bob\repo`)).toBe(String.raw`/home/bob\repo`);
	});

	it.each(["…", String.raw`\u2026`])(
		"loses its start before %s where a detour is complete, and in a panel",
		(mark) => {
			const options = { workspacePath: "/home/alice/project" };
			const { sanitizeCutText } = createIrohRemoteProjectionSanitizer(options);
			expect(sanitizeCutText(`see /home/alice/other/..${mark}`)).toBe(`see ${mark}`);
			const redactor = remoteProfile({
				grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
				redaction: options,
			}).redactor();
			const panel = (line: string): LiveItem => ({
				type: "set",
				key: "ext_panel/ci/log",
				value: {
					kind: "ext_panel",
					extension: "ci",
					placement: "sidebar",
					node: { type: "terminal", key: "out", lines: [line] },
				},
			});
			const items = [panel(`{"at": "/home/alice/pro${mark}"}`)];
			expect(
				redactor.redact({ type: "live", subscriptionId: "s", basedOn: 1, seq: 1, reset: true, items }),
			).toMatchObject({ items: [panel(`{"at": "${mark}"}`)] });
		},
	);

	it("keeps the line break before a cut whose letter is that of the workspace's drive", () => {
		rules.platform = "win32";
		vi.spyOn(process, "cwd").mockReturnValue(String.raw`C:\work`);
		const { sanitizeCutText } = createIrohRemoteProjectionSanitizer({ workspacePath: String.raw`N:\repo` });
		for (const [depth, text] of ["built\n…", ...jsonOneToThreeDeep("built\n…")].entries()) {
			expect(parsed(sanitizeCutText(text), depth), text).toBe("built\n…");
		}
		expect(sanitizeCutText("built\nN…")).toBe("built\n…");
	});
});

describe("redaction of very long text", () => {
	const PIECES = [
		"\\",
		"'",
		'"',
		"\\'",
		"/\\",
		"D:",
		"/c/",
		" /",
		"/a/..",
		"%25",
		"\\u0027",
		"/sessions/",
		".jsonl ",
		'"~',
	];
	const REPEATS = 100_000;

	describe.each([
		{ platform: "posix", cwd: "/work", root: "/home/bob/my repo" },
		{ platform: "win32", cwd: String.raw`D:\work`, root: String.raw`D:\home\bob\my repo` },
	] as const)("by the path rules of $platform", ({ platform, cwd, root }) => {
		useRules(platform, cwd);

		it.each(PIECES)(
			"takes linear time and under a second for very many of %s",
			(piece) => {
				const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath: root });
				const inside = root.length - " repo".length;
				const ways: Array<(text: string) => unknown> = [
					(text) => sanitizer.sanitizeText(text),
					(path) => sanitizer.sanitizeValue({ path }),
					(text) => sanitizer.sanitizeCutText(`${text}…`),
					(text) => sanitizer.sanitizeText(text.slice(0, text.length - sanitizer.rootPrefixSuffix(text))),
				];
				const texts = (repeats: number): string[] => [
					piece.repeat(repeats),
					root.slice(0, root.lastIndexOf("my") - 1) + piece.repeat(repeats),
					root.slice(0, inside) + piece.repeat(repeats) + root.slice(inside),
				];
				// The time of one call for each text and way. Windows counts processor time in steps of about 16 ms, which one
				// call on a short text does not reach: a shorter text is redacted as many times as make up the whole length.
				const milliseconds = (repeats: number): number[] => {
					const calls = REPEATS / repeats;
					return texts(repeats).flatMap((text) =>
						ways.map(
							(redact) =>
								processorMilliseconds(() => {
									for (let call = 0; call < calls; call++) redact(text);
								}) / calls,
						),
					);
				};
				// Both lengths in turn, so that a slow moment of the computer meets both.
				const rounds = [1, 2, 3].map(() => ({
					short: milliseconds(REPEATS / 16),
					whole: milliseconds(REPEATS),
				}));
				/** The fastest of its three rounds for each call. */
				const fastest = (length: "short" | "whole"): number[] =>
					rounds[0][length].map((_, call) => Math.min(...rounds.map((round) => round[length][call])));
				const sum = (times: number[]): number => times.reduce((total, time) => total + time, 0);
				expect(Math.max(...fastest("whole"))).toBeLessThan(1_000);
				// 16 times the text takes 16 times as long, and 256 times when the work grows with the square of the length.
				// What takes almost no time says nothing about how it grows.
				expect(sum(fastest("whole"))).toBeLessThan(40 * Math.max(sum(fastest("short")), 10));
			},
			120_000,
		);
	});
});
