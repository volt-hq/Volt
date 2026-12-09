import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lspResult } from "../src/core/lsp/outcome.ts";
import type { ToolDiagnosticsProvider, ToolMutationBaseline } from "../src/core/tools/diagnostics-provider.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { scratchWriteViolation, type WriteConfinement } from "../src/core/tools/scratch-write.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

const posixOnly = it.skipIf(process.platform === "win32");

describe("scratch write confinement", () => {
	let root: string;
	let repo: string;
	let scratch: string;

	beforeEach(() => {
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-scratch-write-")));
		repo = join(root, "repo");
		scratch = join(root, "session", "scratch");
		mkdirSync(repo);
		mkdirSync(scratch, { recursive: true });
		writeFileSync(join(repo, "target.txt"), "original");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function tools(confinement: WriteConfinement | undefined) {
		const writeConfinement = () => confinement;
		return {
			write: createWriteToolDefinition(repo, { writeConfinement }),
			edit: createEditToolDefinition(repo, { writeConfinement }),
		};
	}

	function write(confinement: WriteConfinement | undefined, path: string, content: string) {
		return tools(confinement).write.execute("call", { path, content }, undefined, undefined, undefined as never);
	}

	function edit(confinement: WriteConfinement | undefined, path: string, oldText: string, newText: string) {
		return tools(confinement).edit.execute(
			"call",
			{ path, edits: [{ oldText, newText }] },
			undefined,
			undefined,
			undefined as never,
		);
	}

	it("accepts targets strictly inside the scratch directory, existing or not", () => {
		writeFileSync(join(scratch, "note.md"), "x");
		expect(scratchWriteViolation(join(scratch, "note.md"), scratch)).toBeUndefined();
		expect(scratchWriteViolation(join(scratch, "a", "b", "c.md"), scratch)).toBeUndefined();
		expect(scratchWriteViolation(scratch, scratch)).toContain("outside");
		expect(scratchWriteViolation(join(scratch, "..", "output", "x"), scratch)).toContain("outside");
		expect(scratchWriteViolation(`${scratch}-sibling`, scratch)).toContain("outside");
		expect(scratchWriteViolation(join(repo, "target.txt"), scratch)).toContain("outside");
	});

	posixOnly("accepts the scratch directory named through a link to it, and refuses a linked scratch directory", () => {
		const alias = join(root, "alias");
		symlinkSync(join(root, "session"), alias);
		expect(scratchWriteViolation(join(scratch, "note.md"), join(alias, "scratch"))).toBeUndefined();

		const linkedScratch = join(root, "linked-scratch");
		symlinkSync(repo, linkedScratch);
		expect(scratchWriteViolation(join(linkedScratch, "target.txt"), linkedScratch)).toContain("not a directory");
	});

	posixOnly("refuses links on the way and hard-linked files", () => {
		symlinkSync(join(repo, "target.txt"), join(scratch, "file-link"));
		symlinkSync(repo, join(scratch, "dir-link"));
		linkSync(join(repo, "target.txt"), join(scratch, "hard-link"));
		mkdirSync(join(scratch, "dir"));

		expect(scratchWriteViolation(join(scratch, "file-link"), scratch)).toContain("symbolic link");
		expect(scratchWriteViolation(join(scratch, "dir-link", "new.txt"), scratch)).toContain("symbolic link");
		expect(scratchWriteViolation(join(scratch, "hard-link"), scratch)).toContain("hard links");
		expect(scratchWriteViolation(join(scratch, "dir"), scratch)).toContain("not a regular file");
	});

	it("writes and edits inside the scratch directory, creating parent directories", async () => {
		const note = join(scratch, "drafts", "pr.md");
		await write({ scratchDirectory: scratch }, note, "body one\n");
		await edit({ scratchDirectory: scratch }, note, "one", "two");
		expect(readFileSync(note, "utf8")).toBe("body two\n");

		// A shorter rewrite leaves no trailing bytes of the earlier content.
		await write({ scratchDirectory: scratch }, note, "x");
		expect(readFileSync(note, "utf8")).toBe("x");
	});

	it("reports the file before a confined write as the unconfined write does: absent when new", async () => {
		const baselines: (ToolMutationBaseline | undefined)[] = [];
		const diagnosticsProvider: ToolDiagnosticsProvider = {
			getDiagnostics: async (_absolutePath, _content, before) => {
				baselines.push(before);
				return lspResult("empty", "");
			},
		};
		const confined = createWriteToolDefinition(repo, {
			diagnosticsProvider,
			writeConfinement: () => ({ scratchDirectory: scratch }),
		});
		const note = join(scratch, "note.md");
		await confined.execute("call", { path: note, content: "first" }, undefined, undefined, undefined as never);
		await confined.execute("call", { path: note, content: "second" }, undefined, undefined, undefined as never);
		expect(baselines).toEqual([{ kind: "absent" }, { kind: "file", content: "first" }]);
		expect(readFileSync(note, "utf8")).toBe("second");
	});

	it("refuses confined writes outside the scratch directory, or without one", async () => {
		await expect(write({ scratchDirectory: scratch }, "target.txt", "changed")).rejects.toThrow(
			"Writes are limited to the session scratch directory",
		);
		await expect(edit({ scratchDirectory: scratch }, "target.txt", "original", "changed")).rejects.toThrow(
			"Writes are limited to the session scratch directory",
		);
		await expect(write({ scratchDirectory: undefined }, join(scratch, "x"), "x")).rejects.toThrow(
			"this session has none",
		);
		expect(readFileSync(join(repo, "target.txt"), "utf8")).toBe("original");
	});

	it("reports a missing file to a confined edit as the unconfined edit does", async () => {
		await expect(edit({ scratchDirectory: scratch }, join(scratch, "missing.md"), "a", "b")).rejects.toThrow(
			"Could not edit file",
		);
	});

	posixOnly("refuses confined writes through links, leaving the target unchanged", async () => {
		symlinkSync(join(repo, "target.txt"), join(scratch, "file-link"));
		linkSync(join(repo, "target.txt"), join(scratch, "hard-link"));
		const confinement = { scratchDirectory: scratch };

		await expect(write(confinement, join(scratch, "file-link"), "changed")).rejects.toThrow("symbolic link");
		await expect(write(confinement, join(scratch, "hard-link"), "changed")).rejects.toThrow("hard links");
		await expect(edit(confinement, join(scratch, "hard-link"), "original", "changed")).rejects.toThrow("hard links");
		expect(readFileSync(join(repo, "target.txt"), "utf8")).toBe("original");
	});

	it("writes anywhere without confinement", async () => {
		await write(undefined, "target.txt", "changed");
		expect(readFileSync(join(repo, "target.txt"), "utf8")).toBe("changed");
	});

	it("cannot combine confinement with custom file operations", () => {
		const writeConfinement = () => ({ scratchDirectory: scratch });
		expect(() =>
			createWriteToolDefinition(repo, {
				writeConfinement,
				operations: { writeFile: async () => {}, mkdir: async () => {} },
			}),
		).toThrow("local file system");
		expect(() =>
			createEditToolDefinition(repo, {
				writeConfinement,
				operations: { readFile: async () => Buffer.from(""), writeFile: async () => {}, access: async () => {} },
			}),
		).toThrow("local file system");
	});
});
