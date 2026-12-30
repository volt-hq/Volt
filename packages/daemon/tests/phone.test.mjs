import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const adapter = readFileSync(new URL("../src/phone.mjs", import.meta.url), "utf8");

test("phone creation distinguishes transient and full stores from bad logs without leaking diagnostics", (t) => {
	const root = mkdtempSync(join(tmpdir(), "voltd-phone-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	for (const [code, failure] of [
		["store_full", "host_storage_full"],
		["store_busy", "workspace_unavailable"],
		["store_io_error", "workspace_unavailable"],
		["session_not_found", "session_unavailable"],
	]) {
		const source = `import { SessionManager as Manager } from "./src/core/session-manager.ts";
			import { SessionStoreError as Failure } from "./src/core/session-store/types.ts";
			Manager.create = async () => { throw new Failure(${JSON.stringify(code)}, "private location"); };
			${adapter}`;
		const result = spawnSync(process.execPath, ["--conditions=volt-source", "--input-type=module", "--eval", source], {
			cwd: new URL("../../coding-agent/", import.meta.url),
			env: { SystemRoot: process.env.SystemRoot, VOLT_CODING_AGENT_DIR: root, VOLT_OFFLINE: "1" },
			windowsHide: true,
			timeout: 15_000,
			encoding: "utf8",
			input: JSON.stringify({ root, resourcesRoot: root, cwd: root, target: "last" }),
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { failure }, code);
	}
});
