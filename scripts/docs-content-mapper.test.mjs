import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const tsc = join(root, "node_modules/typescript/bin/tsc");

function check(t, markdown) {
	const cwd = mkdtempSync(join(tmpdir(), "volt-docs-mapper-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(join(cwd, "example.md"), markdown);
	writeFileSync(
		join(cwd, "tsconfig.json"),
		JSON.stringify({
			extends: join(root, "tsconfig.docs.json"),
			compilerOptions: { types: [] },
			files: ["example.md"],
		}),
	);
	const result = spawnSync(process.execPath, [tsc, "--runExternalCode", "--pretty", "false", "-p", "."], {
		cwd,
		encoding: "utf8",
		timeout: 30000,
	});
	if (result.error) throw result.error;
	return { status: result.status, output: result.stdout + result.stderr };
}

test("checks only marked fences as independent modules without running them", (t) => {
	const result = check(t, [
		"```typescript",
		"const value = ...;",
		"```",
		"````markdown",
		"```ts check",
		"this is not TypeScript",
		"```",
		"````",
		"```typescript check",
		"const value = await Promise.resolve(1);",
		'throw new Error("must not run");',
		"```",
		"```ts check",
		'const value = "other example";',
		"```",
	].join("\n"));
	assert.equal(result.status, 0, result.output);
});

test("maps both primary and supplemental errors to Markdown after Unicode and CRLF", (t) => {
	const result = check(t, [
		"# Résumé \u{1d49c}",
		"```typescript check",
		"const first: string = 1;",
		"```",
		"Some prose.",
		"~~~ts check",
		"const second = first;",
		"~~~",
	].join("\r\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(3,7\): error TS2322:/);
	assert.match(result.output, /example\.md\(7,16\): error TS2304:/);
});

test("fails if no examples are checked or a checked fence is unclosed", (t) => {
	for (const [markdown, error] of [
		["# Just prose", /No checked TypeScript examples/],
		["```typescript check\nconst unfinished = 1;", /Unclosed checked TypeScript fence/],
	]) {
		const result = check(t, markdown);
		assert.notEqual(result.status, 0);
		assert.match(result.output, error);
	}
});
