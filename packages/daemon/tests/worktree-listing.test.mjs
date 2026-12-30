import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const adapter = readFileSync(new URL("../src/index.mjs", import.meta.url), "utf8") +
	readFileSync(new URL("../src/checkout/listing.mjs", import.meta.url), "utf8");

test("#2036 listing checks the exact store and generation without adopting same-id sessions", (t) => {
	const root = realpathSync.native(mkdtempSync(join(process.env.VOLT_SCRATCH_DIR ?? tmpdir(), "voltd-list-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "worktrees", "repo", "release");
	const cwd = join(path, "src");
	const sibling = `${path}-other`;
	for (const dir of [cwd, sibling]) mkdirSync(dir, { recursive: true });
	const run = (source, input) => {
		const result = spawnSync(process.execPath, ["--conditions=volt-source", "--input-type=module", "--eval", source], {
			cwd: new URL("../../coding-agent/", import.meta.url),
			env: { SystemRoot: process.env.SystemRoot, VOLT_CODING_AGENT_DIR: root, VOLT_SYSTEM_TEMP_DIR: join(root, "tmp"), VOLT_OFFLINE: "1" },
			windowsHide: true,
			timeout: 15_000,
			encoding: "utf8",
			input: JSON.stringify(input),
		});
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	};
	const createdAt = 1_750_000_000_000;
	const [shared, old] = run(`
		import { readFileSync } from "node:fs";
		import { join } from "node:path";
		import { mock } from "node:test";
		import { SessionManager } from "./src/core/session-manager.ts";
		process.execArgv = ["--conditions=volt-source"];
		const { cwd, sibling, createdAt } = JSON.parse(readFileSync(0, "utf8"));
		const create = async (directory, id, path = cwd) => {
			const store = join(process.env.VOLT_CODING_AGENT_DIR, directory);
			const log = await SessionManager.create(path, store, { id });
			await log.closePersistence();
			return log.getSessionRef();
		};
		mock.timers.enable({ apis: ["Date"], now: createdAt - 1 });
		await create("sessions", "old");
		await create("sessions", "sibling", sibling);
		const shared = await create("custom", "shared");
		mock.timers.tick(1);
		await create("sessions", "shared");
		await create("sessions", "not-bound");
		const old = await create("custom", "old");
		process.stdout.write(JSON.stringify([shared, old]));
	`, { cwd, sibling, createdAt });
	const record = {
		path, createdAt,
		sessionIds: ["old", "shared", "unknown", "sibling"],
		defaultSessionIds: ["old"],
		customSessionRefs: [shared],
	};
	assert.deepEqual(run(adapter, [
		record,
		{ ...record, defaultSessionIds: ["old", "shared"], customSessionRefs: [shared, old] },
		{ ...record, customSessionRefs: [{ ...shared, sessionGeneration: "replaced" }] },
		{ ...record, customSessionRefs: [{ ...shared, storeId: "different" }] },
		{ ...record, customSessionRefs: [{ ...shared, sessionDirectory: join(root, "missing") }] },
		{ ...record, defaultSessionIds: [], customSessionRefs: [] },
	]), [["old", "shared"], [], ["old"], ["old"], ["old"], ["old"]]);
});
