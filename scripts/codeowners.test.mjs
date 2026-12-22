import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rules = readFileSync(join(root, ".github/CODEOWNERS"), "utf8")
	.split(/\r?\n/)
	.filter((line) => line.trim() !== "" && !line.startsWith("#"))
	.map((line) => line.trim().split(/\s+/));
const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
	.split("\n")
	.filter(Boolean);

/** The forms CODEOWNERS uses here: a path from the root, a folder with its trailing slash, and `*` within one folder. */
function matcher(pattern) {
	const source = pattern.slice(1).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
	return new RegExp(`^${source}${pattern.endsWith("/") ? "" : "$"}`);
}

test("every path the maintainer has to approve names a file that is there", () => {
	assert.ok(rules.length > 0);
	for (const [pattern, ...owners] of rules) {
		assert.match(pattern, /^\/(?!.*\*\*)/, `${pattern}: write it from the root, without **`);
		assert.deepEqual(owners, ["@hansjm10"], pattern);
		// A path that names nothing protects nothing: the file moved, and its rule has to move with it.
		assert.ok(files.some((file) => matcher(pattern).test(file)), `${pattern} names no file`);
	}
});

test("the sensitive parts of Volt are the maintainer's to approve, and ordinary code is not", () => {
	const owned = (path) => rules.some(([pattern]) => matcher(pattern).test(path));
	for (const path of [
		".github/CODEOWNERS",
		".github/workflows/ci.yml",
		"packages/coding-agent/src/daemon/worktree-lifecycle.ts",
		"packages/coding-agent/src/daemon/worker/new-file.ts",
		"packages/protocol/src/index.ts",
		"packages/coding-agent/src/core/auth-storage.ts",
		"packages/coding-agent/src/core/session-store/schema.ts",
		"packages/tui/package.json",
		"site/public/install.sh",
	])
		assert.ok(owned(path), path);
	for (const path of ["packages/tui/src/editor.ts", "packages/coding-agent/src/core/auth-storage.test.ts", "packages/coding-agent/docs/mcp.md", "README.md"])
		assert.ok(!owned(path), path);
});
