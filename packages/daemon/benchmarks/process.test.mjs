import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const cwd = resolve(import.meta.dirname, "..");
const binary = join(
	process.env.CARGO_TARGET_DIR || "target",
	"debug",
	process.platform === "win32" ? "voltd.exe" : "voltd",
);

function run(...args) {
	const root = mkdtempSync(join(tmpdir(), "voltd-test-"));
	try {
		const result = spawnSync(process.execPath, ["--conditions=volt-source", "benchmarks/process.mjs", ...args], {
			cwd,
			encoding: "utf8",
			timeout: 180_000,
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				HOME: root,
				USERPROFILE: root,
				TMP: root,
				TEMP: root,
				TMPDIR: root,
				VOLT_CODING_AGENT_DIR: join(root, "not-the-benchmark-profile"),
				VOLT_PROFILE: "not-a-real-profile",
			},
		});
		assert.ifError(result.error);
		assert.deepEqual(readdirSync(root), [], "benchmark left files or used the inherited profile");
		return result;
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5 });
	}
}

test("reports fresh daemon and worker samples and their medians", () => {
	const result = run("--binary", binary, "--runs", "2");
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.binary, resolve(cwd, binary));
	assert.equal(report.samples.length, 2);
	for (const metric of ["startupMs", "idleDaemonRssBytes", "openConnectMs", "workerRssBytes"]) {
		const [a, b] = report.samples.map((sample) => sample[metric]);
		assert.ok(Number.isFinite(a) && a > 0 && Number.isFinite(b) && b > 0, metric);
		assert.equal(report.medians[metric], (a + b) / 2);
	}
});

test("rejects invalid run counts and cleans up after startup failures", () => {
	for (const [args, message] of [
		[["--runs", "0"], /--runs/],
		[["--runs", "1.5"], /--runs/],
		[["--binary", "missing-voltd"], /missing-voltd.*ENOENT/],
		[["--binary", process.execPath], /exited before publishing/],
	]) {
		const result = run(...args);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, message);
	}
});
