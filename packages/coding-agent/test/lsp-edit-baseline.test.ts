import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLspConfig } from "../src/core/lsp/config.ts";
import { LspManager } from "../src/core/lsp/manager.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

const roots: string[] = [];
const managers: LspManager[] = [];
afterEach(() => {
	for (const manager of managers.splice(0)) manager.dispose();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(pull: boolean, serverArgs: string[] = []) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-edit-baseline-")));
	roots.push(root);
	const manager = new LspManager({
		cwd: root,
		config: resolveLspConfig({
			idleShutdownMs: 0,
			settleMs: 3000,
			servers: {
				fake: {
					command: [
						process.execPath,
						join(__dirname, "fixtures/fake-lsp-server.mjs"),
						...(pull ? ["--pull"] : []),
						...serverArgs,
					],
					fileExtensions: [".foo"],
					rootMarkers: [],
				},
			},
		}),
	});
	managers.push(manager);
	const editTool = createEditToolDefinition(root, { diagnosticsProvider: manager });
	const writeTool = createWriteToolDefinition(root, { diagnosticsProvider: manager });
	return {
		root,
		edit: async (path: string, oldText: string, newText: string) =>
			(await editTool.execute("edit", { path, edits: [{ oldText, newText }] }, undefined, undefined, {} as never))
				.details,
		write: async (path: string, content: string) =>
			(await writeTool.execute("write", { path, content }, undefined, undefined, {} as never)).details,
	};
}

describe.each([false, true])("automatic diagnostics against a pre-edit baseline (pull=%s)", (pull) => {
	it("reports only findings the edit introduced, across line shifts", async () => {
		const { root, edit } = setup(pull);
		writeFileSync(join(root, "a.foo"), "header\nSTABLE one\n");

		// Unopened file: the baseline is collected from the pre-edit content.
		const shifted = await edit("a.foo", "header", "header\nmore");
		expect(shifted?.diagnostics).toBe(
			"a.foo: 1 pre-existing diagnostic not shown (present before this edit; use lsp diagnostics for the full list).",
		);
		expect(shifted?.lsp).toMatchObject({ outcome: "success", diagnosticCount: 1 });
		expect(shifted?.lsp?.baseline).toMatchObject({ source: "collection", diagnosticCount: 1 });

		const introduced = await edit("a.foo", "more", "more\nERROR two");
		expect(introduced?.diagnostics).toBe(
			"New diagnostics (fresh):\na.foo(3,1): error: found ERROR on line 3 [fake 1234]",
		);
		if (!pull)
			expect(introduced?.lsp?.baseline).toEqual({ source: "publication", durationMs: 0, diagnosticCount: 1 });

		const resolved = await edit("a.foo", "STABLE one", "fine");
		expect(resolved?.diagnostics).toBe(
			"a.foo: 1 diagnostic present before this edit no longer reported (fresh snapshot; not a build check).",
		);
	});

	it("reports every finding in a created file and none of an overwritten file's existing ones", async () => {
		const { root, write } = setup(pull);
		const created = await write("new.foo", "ERROR one\n");
		expect(created?.diagnostics).toContain("New diagnostics (fresh):\nnew.foo(1,1): error: found ERROR on line 1");
		expect(created?.lsp?.baseline).toEqual({ source: "new-file", durationMs: 0, diagnosticCount: 0 });

		writeFileSync(join(root, "old.foo"), "STABLE one\n");
		const overwritten = await write("old.foo", "intro\nSTABLE one\n");
		expect(overwritten?.diagnostics).toContain("1 pre-existing diagnostic not shown");
		expect(overwritten?.diagnostics).not.toContain("found STABLE");
	});
});

it("reuses the publication for unchanged content after other documents synced, without waiting", async () => {
	const { root, edit } = setup(false, ["--publish-changed-only"]);
	writeFileSync(join(root, "a.foo"), "STABLE a\n");
	writeFileSync(join(root, "b.foo"), "b\n");
	await edit("a.foo", "STABLE a", "STABLE a\nmore");
	// Syncing b invalidates a's publication epoch; this server never republishes a.
	await edit("b.foo", "b", "b2");
	const again = await edit("a.foo", "more", "more\nERROR new");
	expect(again?.lsp?.baseline).toEqual({ source: "publication", durationMs: 0, diagnosticCount: 1 });
	expect(again?.diagnostics).toBe("New diagnostics (fresh):\na.foo(3,1): error: found ERROR on line 3 [fake 1234]");
});
