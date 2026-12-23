import type * as Fs from "node:fs";
import type * as Path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createIrohRemoteProjectionSanitizer,
	type IrohRemoteProjectionSanitizer,
	type IrohRemoteSanitizerOptions,
} from "../../../src/core/remote/iroh/sanitizer.ts";

// The path rules of Windows on every platform. No root is looked up: none exists, and a share's host would be asked for.
vi.mock("node:path", async (importOriginal) => (await importOriginal<typeof Path>()).win32);
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	realpathSync: (path: string) => path,
}));

interface Conversation {
	readonly name: string;
	/** The redacted root its texts name. */
	readonly root: string;
	/** Where the process that redacts runs: a conversation's worker runs in its registered workspace. */
	readonly cwd: string;
	readonly options: IrohRemoteSanitizerOptions;
}

const WORKTREES = String.raw`D:\volt\agent\worktrees`;
const PARENT_CHECKOUT: Conversation = {
	name: "a worktree's parent checkout",
	root: String.raw`D:\volt\repo`,
	cwd: String.raw`C:\work`,
	options: {
		workspacePath: String.raw`${WORKTREES}\w1`,
		additionalRedactedPaths: [String.raw`D:\volt\repo`, WORKTREES],
	},
};

function workspaceOn(name: string, root: string): Conversation {
	return { name, root, cwd: root, options: { workspacePath: root } };
}

const BELOW_SHARE = workspaceOn("a workspace on a network share", String.raw`\\server\share\repo`);
const SHARE_ITSELF = workspaceOn("a workspace that is the network share", String.raw`\\nas\repo`);
const DRIVE = workspaceOn("a workspace that is a drive", "D:\\");

function sanitizerFor({ cwd, options }: Conversation): IrohRemoteProjectionSanitizer {
	vi.spyOn(process, "cwd").mockReturnValue(cwd);
	return createIrohRemoteProjectionSanitizer(options);
}

/** `value` as a paired phone reads it from JSON text, and from JSON inside JSON, redacted as text and as a tool result. */
function receivedFromJson(sanitizer: IrohRemoteProjectionSanitizer, value: unknown): Record<string, unknown> {
	const json = JSON.stringify(value);
	const nested = JSON.stringify({ content: json });
	const inner = (text: string): unknown => JSON.parse((JSON.parse(text) as { content: string }).content);
	const asResult = (text: string): string => {
		const result = { role: "toolResult", toolName: "mcp", content: [{ type: "text", text }] };
		return (sanitizer.sanitizeValue(result) as typeof result).content[0].text;
	};
	return {
		"JSON as text": JSON.parse(sanitizer.sanitizeText(json)),
		"JSON as a result": JSON.parse(asResult(json)),
		"JSON inside JSON as text": inner(sanitizer.sanitizeText(nested)),
		"JSON inside JSON as a result": inner(asResult(nested)),
	};
}

/** A result that names `path`, with the escapes and the other values JSON text may hold around it. */
function resultNaming(path: string) {
	return {
		path,
		log: `${path}\n${String.raw`matched \d+\s`} "quoted"\t${String.raw`C:\other\b.ts`}`,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("#1519 host paths whose backslashes JSON escaped, on Windows", () => {
	describe.each([PARENT_CHECKOUT, BELOW_SHARE])("$name", (conversation) => {
		const path = String.raw`${conversation.root}\src\a.ts`;

		it("is redacted in plain values", () => {
			const sanitizer = sanitizerFor(conversation);
			expect(sanitizer.sanitizeValue(resultNaming(path))).toEqual({
				...resultNaming(String.raw`/workspace\src\a.ts`),
				path: "/workspace/src/a.ts",
			});
		});

		it("is redacted in JSON, whose other escapes and values stay", () => {
			const received = receivedFromJson(sanitizerFor(conversation), resultNaming(path));
			for (const [where, value] of Object.entries(received)) {
				expect(value, where).toEqual(resultNaming(String.raw`/workspace\src\a.ts`));
			}
		});

		it("shows no part of the root, wherever a description is cut in it or just after it", () => {
			const sanitizer = sanitizerFor(conversation);
			for (let kept = 1; kept <= path.length; kept++) {
				const cut = { description: `Reads ${path.slice(0, kept)}…`, next: "field" };
				const json = JSON.stringify(cut);
				const nested = JSON.parse(sanitizer.sanitizeCutText(JSON.stringify({ content: json }))) as {
					content: string;
				};
				const received = {
					"on its own": sanitizer.sanitizeValue(cut) as typeof cut,
					"in JSON": JSON.parse(sanitizer.sanitizeCutText(json)) as typeof cut,
					"in JSON inside JSON": JSON.parse(nested.content) as typeof cut,
				};
				// The end of what follows a whole root may be dropped as the start of another.
				const after = path.slice(conversation.root.length, kept);
				const allowed =
					kept < conversation.root.length
						? ["Reads …"]
						: Array.from({ length: after.length + 1 }, (_, shown) => `Reads /workspace${after.slice(0, shown)}…`);
				for (const [where, { description, next }] of Object.entries(received)) {
					expect(allowed, `${path.slice(0, kept)} ${where}`).toContain(description);
					expect(next).toBe("field");
				}
			}
		});
	});

	it("leaves the escape that ends a path's line, and a letter that JSON spelled as an escape", () => {
		const log = (folder: string) =>
			JSON.stringify({ log: `${folder}\n${String.raw`matched \d+\s`}` }).replaceAll("é", String.raw`\u00e9`);
		const nested = (folder: string) => JSON.stringify({ content: log(folder) });
		const sanitizer = sanitizerFor(PARENT_CHECKOUT);
		const folder = `${PARENT_CHECKOUT.root}\\café\\src\\`;
		expect(sanitizer.sanitizeText(log(folder))).toBe(log("/workspace\\café\\src\\"));
		expect(sanitizer.sanitizeText(nested(folder))).toBe(nested("/workspace\\café\\src\\"));
	});

	it("redacts a workspace that is the network share, on its own and in a path", () => {
		const { root } = SHARE_ITSELF;
		const received = receivedFromJson(sanitizerFor(SHARE_ITSELF), { root, path: String.raw`${root}\src\a.ts` });
		for (const [where, value] of Object.entries(received)) {
			expect(value, where).toEqual({ root: "/workspace", path: String.raw`/workspace\src\a.ts` });
		}
	});

	it("redacts a path on a workspace that is a drive, also directly after another escape", () => {
		const log = (path: string) => ({ log: `built\n${path}\nnext "quoted"` });
		const received = receivedFromJson(sanitizerFor(DRIVE), log(String.raw`D:\src\a.ts`));
		for (const [where, value] of Object.entries(received)) {
			expect(value, where).toEqual(log(String.raw`/workspace\src\a.ts`));
		}
	});

	it("leaves each path of a line its own escaping", () => {
		const sanitizer = sanitizerFor({
			...PARENT_CHECKOUT,
			options: { ...PARENT_CHECKOUT.options, additionalRedactedPaths: [SHARE_ITSELF.root, WORKTREES] },
		});
		const plain = String.raw`${WORKTREES}\w2\src`;
		const escapedTwice = String.raw`${SHARE_ITSELF.root}\src`.replaceAll("\\", String.raw`\\\\`);
		expect(sanitizer.sanitizeText(`${plain} ${escapedTwice}`)).toBe(String.raw`/workspace\w2\src /workspace\\\\src`);
		expect(sanitizer.sanitizeText(`${escapedTwice} ${plain}`)).toBe(String.raw`/workspace\\\\src /workspace\w2\src`);
	});

	it("leaves a sibling directory whose name starts with the parent checkout's", () => {
		const sibling = resultNaming(String.raw`${PARENT_CHECKOUT.root}-old\src\a.ts`);
		const sanitizer = sanitizerFor(PARENT_CHECKOUT);
		expect(sanitizer.sanitizeValue(sibling)).toEqual(sibling);
		for (const [where, value] of Object.entries(receivedFromJson(sanitizer, sibling))) {
			expect(value, where).toEqual(sibling);
		}
	});
});
