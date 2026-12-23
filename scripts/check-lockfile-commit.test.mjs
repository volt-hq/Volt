import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("./check-lockfile-commit.mjs", import.meta.url));
const lock = (version) => `${JSON.stringify({ packages: { "node_modules/left-pad": { version } } }, null, "\t")}\n`;

/** A clone at a commit both sides share, whose origin's main has since taken left-pad 2.0.0. */
function repository(t) {
	const root = mkdtempSync(join(tmpdir(), "volt-lockfile-guard-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
	const [origin, clone] = [join(root, "origin"), join(root, "clone")];
	const env = { ...process.env, VOLT_ALLOW_LOCKFILE_CHANGE: "" };
	// The hook that runs this suite sets these for its own repository.
	for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX"]) delete env[name];
	const git = (cwd, ...args) =>
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	const commit = (cwd, file, text) => {
		writeFileSync(join(cwd, file), text);
		git(cwd, "add", file);
		git(cwd, "commit", "--quiet", "-m", `Change ${file}`);
	};
	execFileSync("git", ["init", "--quiet", "-b", "main", origin], { env });
	commit(origin, "package-lock.json", lock("1.0.0"));
	execFileSync("git", ["clone", "--quiet", origin, clone], { env });
	git(clone, "switch", "--quiet", "-c", "work");
	commit(clone, "work.txt", "work\n");
	commit(origin, "package-lock.json", lock("2.0.0"));
	const run = () => spawnSync(process.execPath, [guard], { cwd: clone, env, encoding: "utf8" });
	return { origin, clone, git: (...args) => git(clone, ...args), commit: (file, text) => commit(clone, file, text), run };
}

test("a lock file changed on a branch is reviewed before it is committed", (t) => {
	const { clone, git, run } = repository(t);
	writeFileSync(join(clone, "package-lock.json"), lock("3.0.0"));
	git("add", "package-lock.json");
	const refused = run();
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /changed left-pad 1\.0\.0 -> 3\.0\.0/);
});

test("a merge that brings the lock file as main has it passes, also when the clone has not seen that main", (t) => {
	const { git, run } = repository(t);
	// The merged commit is fetched by itself, as a tool does that leaves the clone's own view of main alone.
	git("fetch", "--quiet", "--refmap=", "origin", "main:refs/heads/seen");
	git("merge", "--quiet", "--no-commit", "--no-ff", "seen");
	assert.notEqual(git("rev-parse", "refs/remotes/origin/main"), git("rev-parse", "seen"));
	const passed = run();
	assert.equal(passed.status, 0, passed.stderr);
	assert.match(passed.stderr, /comes from main with this merge/);
});

test("so does a merge of a branch that took it from main", (t) => {
	const { git, commit, run } = repository(t);
	git("fetch", "--quiet", "origin");
	git("switch", "--quiet", "-c", "below", "origin/main");
	commit("below.txt", "below\n");
	git("switch", "--quiet", "work");
	git("merge", "--quiet", "--no-commit", "--no-ff", "below");
	assert.equal(run().status, 0);
});

test("a merge is no way around the review: neither from another branch nor by an edit on top", (t) => {
	const { clone, git, commit, run } = repository(t);
	git("fetch", "--quiet", "origin");
	git("switch", "--quiet", "-c", "other", "origin/main");
	commit("package-lock.json", lock("6.6.6"));
	git("switch", "--quiet", "work");
	git("merge", "--quiet", "--no-commit", "--no-ff", "other");
	assert.equal(run().status, 1);
	git("merge", "--abort");

	git("merge", "--quiet", "--no-commit", "--no-ff", "origin/main");
	assert.equal(run().status, 0);
	writeFileSync(join(clone, "package-lock.json"), lock("6.6.6"));
	git("add", "package-lock.json");
	assert.equal(run().status, 1);
});

test("where origin cannot be asked, an unknown main is not taken for one", (t) => {
	const { origin, git, run } = repository(t);
	git("fetch", "--quiet", "--refmap=", "origin", "main:refs/heads/seen");
	git("merge", "--quiet", "--no-commit", "--no-ff", "seen");
	rmSync(origin, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	assert.equal(run().status, 1);
});
