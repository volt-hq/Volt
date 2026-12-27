import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { CI_AREAS, selectAreas } from "./ci-changed-areas.mjs";

// The pre-commit hook runs this suite with GIT_DIR and friends pointing at the commit in progress.
// Drop them so the fixture repository below never retargets the developer's checkout.
for (const name of [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_INDEX_VERSION",
	"GIT_NAMESPACE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_PREFIX",
	"GIT_QUARANTINE_PATH",
	"GIT_WORK_TREE",
]) {
	delete process.env[name];
}

const script = fileURLToPath(new URL("./ci-changed-areas.mjs", import.meta.url));
const workflow = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const none = {
	tests: false,
	"workspace-fs-native": false,
	"iroh-native": false,
	"relay-credential-broker": false,
	"daemon-rust": false,
};
const all = {
	tests: true,
	"workspace-fs-native": true,
	"iroh-native": true,
	"relay-credential-broker": true,
	"daemon-rust": true,
};

test("documentation-only changes select no test shard or native job", () => {
	assert.deepEqual(
		selectAreas([
			"README.md",
			"CONTRIBUTING.md",
			"docs/github-release-automation.md",
			"packages/agent/docs/events.md",
			"packages/coding-agent/README.md",
			"packages/daemon/README.md",
			"packages/coding-agent/docs/docs.json",
			"packages/coding-agent/docs/images/tree-view.png",
		]),
		none,
	);
});

test("any other change selects the test shards", () => {
	for (const path of [
		"packages/coding-agent/src/main.ts",
		"packages/coding-agent/test/args.test.ts",
		"packages/coding-agent/examples/extensions/README.md",
		"packages/coding-agent/CHANGELOG.md",
		".changeset/fix-something.md",
		".volt/skills/view-cli.md",
		"scripts/release.mjs",
		"site/package.json",
		"test.sh",
		".github/workflows/build-binaries.yml",
	]) {
		assert.deepEqual(selectAreas([path]), { ...none, tests: true }, path);
	}
	assert.deepEqual(selectAreas(["README.md", "packages/tui/src/tui.ts"]), { ...none, tests: true });
	assert.deepEqual(
		selectAreas(["packages/coding-agent/docs/sqlite-session-storage-design.md"]),
		{ ...none, tests: true },
		"a document a Vitest suite reads is not documentation-only",
	);
});

test("daemon sources, Cargo inputs, tests and benchmarks select the Rust checks", () => {
	for (const path of [
		"src/main.rs",
		"Cargo.toml",
		"Cargo.lock",
		"tests/daemon.rs",
		"benchmarks/workspace.rs",
		"benchmarks/process.mjs",
	]) {
		assert.deepEqual(selectAreas([`packages/daemon/${path}`]), { ...none, tests: true, "daemon-rust": true }, path);
	}
});

test("native and broker jobs run only when their inputs change", () => {
	for (const path of [
		"packages/coding-agent/native/workspace-fs/src/lib.rs",
		"packages/coding-agent/native/workspace-fs/Cargo.lock",
		"packages/coding-agent/native/workspace-fs/deny.toml",
		"packages/coding-agent/native/workspace-fs/prebuilds/linux-x64-musl/workspace-fs.node",
		"scripts/workspace-fs-native.mjs",
	]) {
		assert.deepEqual(selectAreas([path]), { ...none, tests: true, "workspace-fs-native": true }, path);
	}
	for (const path of [
		"package.json",
		"package-lock.json",
		".npmrc",
		"packages/coding-agent/package.json",
		"scripts/check-iroh-native-load.mjs",
	]) {
		assert.deepEqual(selectAreas([path]), { ...none, tests: true, "iroh-native": true }, path);
	}
	assert.deepEqual(selectAreas(["packages/tui/package.json"]), { ...none, tests: true });
	assert.deepEqual(
		selectAreas(["services/relay-credential-broker/go.sum", "services/relay-credential-broker/README.md", "README.md"]),
		{ ...none, "relay-credential-broker": true },
	);
});

test("an empty diff or a change to job selection runs every job", () => {
	assert.deepEqual(selectAreas([]), all);
	assert.deepEqual(selectAreas([".github/workflows/ci.yml"]), all);
	assert.deepEqual(selectAreas(["README.md", "scripts/ci-changed-areas.mjs"]), all);
});

test("the CLI diffs without rename detection and writes GitHub step outputs", (t) => {
	const repository = mkdtempSync(join(tmpdir(), "volt-ci-changed-areas-"));
	t.after(() => rmSync(repository, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", args, { cwd: repository, encoding: "utf8" });
	const commit = (message) =>
		git("-c", "user.name=Volt", "-c", "user.email=volt@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message);
	const nativeSource = join(repository, "packages/coding-agent/native/workspace-fs/src/lib.rs");
	git("init", "--quiet");
	mkdirSync(dirname(nativeSource), { recursive: true });
	writeFileSync(nativeSource, "pub fn native() {}\n");
	git("add", ".");
	commit("native");
	mkdirSync(join(repository, "docs"));
	git("mv", "packages/coding-agent/native/workspace-fs/src/lib.rs", "docs/lib.rs");
	commit("move");

	const output = join(repository, "github-output");
	const run = (...args) =>
		spawnSync(process.execPath, [script, ...args], {
			cwd: repository,
			encoding: "utf8",
			env: { ...process.env, GITHUB_OUTPUT: output },
		});
	const moved = run("--base", "HEAD^1");
	assert.equal(moved.status, 0, moved.stderr);
	assert.equal(
		readFileSync(output, "utf8"),
		"tests=true\nworkspace-fs-native=true\niroh-native=false\nrelay-credential-broker=false\ndaemon-rust=false\n",
		"moving a native source into docs still selects the jobs for its old path",
	);

	rmSync(output);
	const full = run("--all");
	assert.equal(full.status, 0, full.stderr);
	assert.equal(readFileSync(output, "utf8"), `${CI_AREAS.map((area) => `${area}=true`).join("\n")}\n`);

	assert.notEqual(run("--base", "no-such-ref").status, 0, "an unreadable diff fails the job");
	assert.notEqual(run().status, 0);
});

test("CI looks for a pull request's changeset against the base the run checked out", () => {
	const { steps } = workflow.jobs["build-check"];
	assert.equal(steps.find((step) => step.uses?.startsWith("actions/checkout@")).with["fetch-depth"], 2);
	const required = steps.find((step) => step.name === "Require changesets for product changes");
	assert.equal(required.if, "github.event_name == 'pull_request'");
	assert.equal(required.run, "node scripts/check-changesets.mjs --require --base HEAD^1");
});

test("CI gates each job on its area and pushes to main select every area", () => {
	const changes = workflow.jobs.changes;
	assert.deepEqual(
		changes.outputs,
		Object.fromEntries(CI_AREAS.map((area) => [area, `\${{ steps.areas.outputs.${area} }}`])),
	);
	assert.deepEqual(changes.permissions, { contents: "read" });
	const checkout = changes.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
	assert.deepEqual(checkout.with, { "fetch-depth": 2, "persist-credentials": false });
	const select = changes.steps.find((step) => step.id === "areas");
	assert.deepEqual(workflow.on.push.branches, ["main", "boards-try/**"], "a pull request Volt Boards tries with main is checked as one");
	assert.match(
		select.run,
		/if \[ "\$GITHUB_REF" = refs\/heads\/main \]; then\s+node scripts\/ci-changed-areas\.mjs --all\s+else\s+node scripts\/ci-changed-areas\.mjs --base HEAD\^1\s+fi/,
	);

	const gates = {
		"test-linux": "tests",
		"test-windows": "tests",
		"workspace-fs-native": "workspace-fs-native",
		"workspace-fs-musl-load": "workspace-fs-native",
		"iroh-native-darwin-arm64": "iroh-native",
		"relay-credential-broker": "relay-credential-broker",
		"daemon-rust": "daemon-rust",
	};
	for (const [name, job] of Object.entries(workflow.jobs)) {
		if (name in gates) {
			assert.equal(job.needs, "changes", name);
			assert.equal(job.if, `needs.changes.outputs.${gates[name]} == 'true'`, name);
		} else {
			assert.ok(!JSON.stringify(job).includes("needs.changes.outputs.") || name === "build-check-test", name);
		}
	}
	assert.equal(workflow.jobs["build-check"].if, undefined, "build-check validates every change");
});

test("build-check runs the release security suite after npm run check", () => {
	const runs = workflow.jobs["build-check"].steps.map((step) => step.run);
	const check = runs.indexOf("npm run check");
	const releaseSecurity = runs.indexOf("npm run check:release-security");
	assert.notEqual(check, -1, "build-check runs npm run check");
	assert.ok(releaseSecurity > check, "build-check runs npm run check:release-security after npm run check");
});

test("the required check fails closed unless build, change detection and selected Linux and daemon checks pass", () => {
	const job = workflow.jobs["build-check-test"];
	assert.deepEqual(job.needs, ["changes", "build-check", "test-linux", "daemon-rust"]);
	assert.equal(job.if, "always()");
	const [step] = job.steps;
	assert.deepEqual(step.env, {
		CHANGES_RESULT: "${{ needs.changes.result }}",
		BUILD_RESULT: "${{ needs.build-check.result }}",
		TEST_RESULT: "${{ needs.test-linux.result }}",
		TESTS_SELECTED: "${{ needs.changes.outputs.tests }}",
		DAEMON_RESULT: `\${{ needs.daemon-rust.result }}`,
		DAEMON_SELECTED: `\${{ needs.changes.outputs.daemon-rust }}`,
	});
	const passes = (env) =>
		spawnSync("bash", ["-e", "-c", step.run], {
			env: {
				PATH: process.env.PATH,
				CHANGES_RESULT: "success",
				BUILD_RESULT: "success",
				DAEMON_SELECTED: "false",
				DAEMON_RESULT: "skipped",
				...env,
			},
		}).status === 0;

	const selected = { TESTS_SELECTED: "true", TEST_RESULT: "success", DAEMON_SELECTED: "true" };
	assert.equal(passes({ ...selected, DAEMON_RESULT: "success" }), true);
	for (const status of ["skipped", "failure", "cancelled"]) {
		assert.equal(passes({ ...selected, DAEMON_RESULT: status }), false);
	}
	assert.equal(passes({ ...selected, DAEMON_SELECTED: "" }), false);
	assert.equal(passes({ TESTS_SELECTED: "true", TEST_RESULT: "success" }), true);
	assert.equal(passes({ TESTS_SELECTED: "false", TEST_RESULT: "skipped" }), true);
	assert.equal(passes({ TESTS_SELECTED: "true", TEST_RESULT: "failure" }), false);
	assert.equal(passes({ TESTS_SELECTED: "true", TEST_RESULT: "skipped" }), false);
	assert.equal(passes({ TESTS_SELECTED: "true", TEST_RESULT: "cancelled" }), false);
	assert.equal(passes({ TESTS_SELECTED: "", TEST_RESULT: "skipped" }), false);
	assert.equal(passes({ TESTS_SELECTED: "false", TEST_RESULT: "failure" }), false);
	assert.equal(passes({ CHANGES_RESULT: "failure", TESTS_SELECTED: "", TEST_RESULT: "skipped" }), false);
	assert.equal(passes({ BUILD_RESULT: "failure", TESTS_SELECTED: "false", TEST_RESULT: "skipped" }), false);
	assert.equal(passes({ BUILD_RESULT: "skipped", TESTS_SELECTED: "true", TEST_RESULT: "success" }), false);
});
