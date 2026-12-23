/**
 * How a redacted root is found in text (#1529): by its names, with any run of
 * slashes and backslashes between them. However JSON text spells a path below
 * a root, a paired phone reads every value as it was, with `/workspace` for
 * the root.
 */

import type * as Fs from "node:fs";
import type * as Path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createIrohRemoteProjectionSanitizer } from "../src/core/remote/iroh/sanitizer.ts";

// The path rules of macOS and Linux on every platform. No root is looked up: none exists.
vi.mock("node:path", async (importOriginal) => (await importOriginal<typeof Path>()).posix);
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

/** `value` as JSON text, once for each of `depths`, which say of every `/` in turn whether it is written `\/` there. */
function written(value: string, depths: readonly (readonly boolean[])[]): string {
	return depths.reduce((text, escaped) => {
		let slash = 0;
		return JSON.stringify(text).replaceAll("/", () => (escaped[slash++] ? String.raw`\/` : "/"));
	}, value);
}

function parsed(text: string, depth: number): string {
	return depth === 0 ? text : parsed(JSON.parse(text) as string, depth - 1);
}

/** `value` plainly, and as JSON with every `/` written `\/`. */
const plainAndJson = (value: string): string[] => [value, JSON.stringify(value).replaceAll("/", String.raw`\/`)];

// The text between paths holds no name of a root and no `/`. It starts with neither a letter, a digit, `_` nor `-`:
// directly after a root, one of those would make it the name of another directory.
const filler = fc.constantFrom(
	" ",
	"\t",
	"\n",
	String.raw` matched \d+\s `,
	`\n${String.raw`matched \d+\s`}\n`,
	' "quoted" ',
	'"',
	": ",
	"|",
	String.raw` C:\other\b.ts `,
	`\t${String.raw`C:\other\b.ts`}\n`,
);

// A path below the workspace is still resolved, which would take a separator off its end, take out `.` and `..`, and
// compose its letters: no path here ends in a separator or has such a segment, and all of it is NFC.
const path = fc.tuple(
	fc.constantFrom(...ROOTS),
	fc
		.array(fc.constantFrom("src", "a.ts", "two words", "café", String.raw`back\slash`), { maxLength: 3 })
		.map((names) => names.map((name) => `/${name}`).join("")),
);

/** Up to three paths with text between them, each root a piece of its own. */
const pieces = fc
	.tuple(
		fc.option(filler, { nil: "" }),
		path,
		fc.array(fc.tuple(filler, path), { maxLength: 2 }),
		fc.option(filler, { nil: "" }),
	)
	.map(([before, first, more, after]) => [before, ...first, ...more.flat(2), after]);

/** The most slashes `pieces` can hold: three in a root and three below it, three times. */
const SLASHES = 18;
const depths = fc.array(fc.array(fc.boolean(), { minLength: SLASHES, maxLength: SLASHES }), { maxLength: 3 });

describe("a redacted root in text", () => {
	it("is replaced however JSON spells its path, and every value stays otherwise as it was", () => {
		fc.assert(
			fc.property(pieces, depths, (pieces, depths) => {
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
