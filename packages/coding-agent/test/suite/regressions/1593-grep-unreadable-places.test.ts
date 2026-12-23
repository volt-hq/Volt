/**
 * Regression #1593: ripgrep exits with 2 when it could not read a file or
 * folder, also when it searched all the rest, and grep then threw away every
 * match and answered with the error alone. A search that ran to its end is now
 * a result that says what could not be searched.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createGrepTool, type GrepToolInput } from "../../../src/core/tools/grep.ts";
import { presentGrep } from "../../../src/core/tools/query-presenters.ts";
import { ensureTool } from "../../../src/utils/tools-manager.ts";

const WARNING = {
	type: "text",
	key: "warning",
	text: "[Truncated: some files could not be searched]",
	token: "warning",
};

/** Windows has no such modes, and root reads everything. */
const itWithModes = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

let folder: string;
let locked: string[];

beforeAll(async () => {
	if (!(await ensureTool("rg", true))) throw new Error("These tests need ripgrep");
}, 120_000);

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "volt-1593-"));
	locked = [];
});

afterEach(() => {
	// A folder without permissions cannot be deleted.
	for (const path of locked) chmodSync(path, 0o700);
	rmSync(folder, { recursive: true, force: true });
});

function lock(path: string): string {
	locked.push(path);
	chmodSync(path, 0o000);
	return path;
}

function lockedFolder(): string {
	const path = join(folder, "locked");
	mkdirSync(path);
	writeFileSync(join(path, "inside.txt"), "needle\n");
	return lock(path);
}

function lockedFile(name: string): string {
	const path = join(folder, name);
	writeFileSync(path, "needle\n");
	return lock(path);
}

/** Five files with a match, and the lines grep answers for them. */
function matchingFiles(): string[] {
	const names = Array.from({ length: 5 }, (_, index) => `a${index + 1}.txt`);
	for (const name of names) writeFileSync(join(folder, name), "needle\n");
	return names.map((name) => `${name}:1: needle`);
}

/** What grep answers, as the tool returned it, as text, and as its card. */
async function grep(input: Partial<GrepToolInput> = {}) {
	const args = { pattern: "needle", ...input };
	const result = await createGrepTool(folder).execute("grep", args);
	const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	const card = presentGrep({
		args,
		argsComplete: true,
		state: "done",
		result: { ...result, isError: false, partial: false },
		cwd: folder,
	});
	return { result, text, card };
}

describe("regression #1593: grep keeps what it found beside a place it cannot read", () => {
	itWithModes.each([
		{ place: "folder", make: lockedFolder },
		{ place: "file", make: () => lockedFile("locked.txt") },
	])("returns every match and names the unreadable $place", async ({ make }) => {
		const matches = matchingFiles();
		const unreadable = make();
		const { result, text, card } = await grep();

		// ripgrep searches in parallel, so the matches come in any order.
		const lines = text.split("\n");
		expect(lines.slice(0, -2).sort()).toEqual(matches);
		expect(lines.at(-2)).toBe("");
		expect(lines.at(-1)).toMatch(/^\[Not everything could be searched: .*Permission denied.*\]$/);
		expect(lines.at(-1)).toContain(unreadable);
		expect(result.details).toEqual({ searchIncomplete: true });

		expect(card.summary).toEqual([
			{ type: "text", key: "count", text: "5 matches", token: "muted" },
			{ type: "terminal", key: "output", lines: lines.slice(0, 5) },
			WARNING,
		]);
		expect(card.body).toBeUndefined();
	});

	itWithModes("gives three messages and the number of the others on one line", async () => {
		writeFileSync(join(folder, "a.txt"), "needle\n");
		for (let index = 1; index <= 5; index++) lockedFile(`locked${index}.txt`);
		const { text } = await grep();

		const [match, blank, notice, ...rest] = text.split("\n");
		expect([match, blank, rest]).toEqual(["a.txt:1: needle", "", []]);
		expect(notice.match(/Permission denied/g)).toHaveLength(3);
		expect(notice).toMatch(/^\[Not everything could be searched: .*; and 2 more\]$/);
	});

	itWithModes("says that nothing matched and what it could not search", async () => {
		writeFileSync(join(folder, "a.txt"), "hay\n");
		const unreadable = lockedFolder();
		const { result, text, card } = await grep();

		const [answer, blank, notice, ...rest] = text.split("\n");
		expect([answer, blank, rest]).toEqual(["No matches found", "", []]);
		expect(notice).toMatch(/^\[Not everything could be searched: .*\]$/);
		expect(notice).toContain(unreadable);
		expect(result.details).toEqual({ searchIncomplete: true });
		expect(card.summary).toEqual([{ type: "text", key: "count", text: "No matches found", token: "muted" }, WARNING]);
	});

	it("still fails for an invalid pattern, an invalid glob and a missing path", async () => {
		matchingFiles();
		await expect(grep({ pattern: "(" })).rejects.toThrow(/regex parse error/);
		await expect(grep({ glob: "{a" })).rejects.toThrow(/error parsing glob '\{a'/);
		await expect(grep({ path: "missing" })).rejects.toThrow(`Path not found: ${join(folder, "missing")}`);
	});

	const LIMIT_NOTICE = "\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]";

	it("says only that the match limit was reached when everything can be read", async () => {
		matchingFiles();
		const { result, text } = await grep({ limit: 2 });
		expect(text.endsWith(LIMIT_NOTICE)).toBe(true);
		expect(result.details).toEqual({ matchLimitReached: 2 });
	});

	itWithModes("says only that the match limit was reached beside an unreadable folder", async () => {
		matchingFiles();
		lockedFolder();
		const { result, text } = await grep({ limit: 2 });
		expect(text.endsWith(LIMIT_NOTICE)).toBe(true);
		expect(result.details).toEqual({ matchLimitReached: 2 });
	});

	it("answers as before when everything can be read", async () => {
		writeFileSync(join(folder, "a.txt"), "needle\n");
		const found = await grep();
		expect(found.result).toEqual({ content: [{ type: "text", text: "a.txt:1: needle" }] });
		expect(found.result).not.toHaveProperty("details");
		expect(found.card.summary).toEqual([
			{ type: "text", key: "count", text: "1 match", token: "muted" },
			{ type: "terminal", key: "output", lines: ["a.txt:1: needle"] },
		]);

		const nothing = await grep({ pattern: "absent" });
		expect(nothing.result).toEqual({ content: [{ type: "text", text: "No matches found" }] });
		expect(nothing.result).not.toHaveProperty("details");
		expect(nothing.card.summary).toEqual([{ type: "text", key: "count", text: "No matches found", token: "muted" }]);
	});
});
