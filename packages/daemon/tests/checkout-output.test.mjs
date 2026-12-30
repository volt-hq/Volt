import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const adapter = readFileSync(new URL("../src/checkout-output.mjs", import.meta.url), "utf8");

function identity(path) {
	const { dev, ino } = lstatSync(path, { bigint: true });
	return { dev: String(dev), ino: String(ino) };
}

test("released-checkout removal requires both pinned identities and preserves siblings", (t) => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "voltd-output-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "released");
	mkdirSync(path);
	writeFileSync(join(path, "leftover"), "output");
	writeFileSync(join(root, "sibling"), "keep");
	const request = { operation: "released", path, parent: identity(root), target: identity(path) };
	const run = (input) => {
		const result = spawnSync(process.execPath, ["--conditions=volt-source", "--input-type=module", "--eval", adapter], {
			cwd: new URL("../../coding-agent/", import.meta.url),
			env: { SystemRoot: process.env.SystemRoot, VOLT_CODING_AGENT_DIR: root, VOLT_OFFLINE: "1" },
			windowsHide: true,
			timeout: 15_000,
			encoding: "utf8",
			input: JSON.stringify(input),
		});
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	};
	for (const pin of ["parent", "target"]) {
		assert.equal(run({ ...request, [pin]: { ...request[pin], ino: "changed" } }), false);
		assert.equal(readFileSync(join(path, "leftover"), "utf8"), "output");
	}
	assert.equal(run(request), true);
	assert.equal(existsSync(path), false);
	assert.equal(readFileSync(join(root, "sibling"), "utf8"), "keep");
});
