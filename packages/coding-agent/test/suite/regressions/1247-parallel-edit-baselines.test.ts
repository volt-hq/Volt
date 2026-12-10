// Regression for https://github.com/volt-hq/Volt/issues/1247
//
// A pre-edit baseline holds the server document at the pre-edit content while
// the file on disk already has the edit. Automatic checks of other files edited
// in parallel refreshed open documents from disk first, treated that held
// snapshot as an outside change, and resynced it. The baseline collection then
// lost its document and the report listed pre-existing findings as new.

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveLspConfig } from "../../../src/core/lsp/config.ts";
import { LspManager } from "../../../src/core/lsp/manager.ts";
import { createEditToolDefinition } from "../../../src/core/tools/edit.ts";

const FAKE_SERVER = join(__dirname, "..", "..", "fixtures", "fake-lsp-server.mjs");
const roots: string[] = [];
const managers: LspManager[] = [];

afterEach(() => {
	for (const manager of managers.splice(0)) manager.dispose();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each([[[]], [["--no-version"]]])(
	"keeps each file's pre-edit baseline when different files are edited in parallel (server args %j)",
	async (serverArgs: string[]) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-parallel-baseline-")));
		roots.push(root);
		const manager = new LspManager({
			cwd: root,
			config: resolveLspConfig({
				idleShutdownMs: 0,
				settleMs: 3000,
				servers: {
					fake: {
						command: [process.execPath, FAKE_SERVER, "--delay", "300", ...serverArgs],
						fileExtensions: [".foo"],
						rootMarkers: [],
					},
				},
			}),
		});
		managers.push(manager);
		const editTool = createEditToolDefinition(root, { diagnosticsProvider: manager });
		const names = ["a", "b", "c"];
		for (const name of names) writeFileSync(join(root, `${name}.foo`), `STABLE ${name}\n`);

		const results = await Promise.all(
			names.map(
				async (name) =>
					(
						await editTool.execute(
							name,
							{ path: `${name}.foo`, edits: [{ oldText: `STABLE ${name}`, newText: `STABLE ${name}\nmore` }] },
							undefined,
							undefined,
							{} as never,
						)
					).details,
			),
		);

		for (const details of results) {
			expect(details?.lsp?.baseline).toMatchObject({ source: "collection", diagnosticCount: 1 });
			expect(details?.diagnostics).not.toContain("found STABLE");
		}
	},
);
