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
			compilerOptions: { typeRoots: [join(root, "node_modules/@types")] },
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

test("binds real SDK types only in the requested context and keeps Markdown positions", (t) => {
	const result = check(t, [
		"# Résumé \u{1d49c}",
		"```ts check extension",
		'volt.on("session_start", (_event, ctx) => ctx.ui.notify("Ready"));',
		"```",
		"```ts check command",
		"await ctx.waitForIdle();",
		"```",
		"```ts check context",
		"await ctx.waitForIdle();",
		"```",
		"```ts check",
		"volt.getCommands();",
		"```",
	].join("\r\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(9,11\): error TS2339:.*ExtensionContext/);
	assert.match(result.output, /example\.md\(12,1\): error TS2304:.*volt/);
	assert.equal(result.output.match(/error TS/g)?.length, 2, result.output);
});

test("reports missing examples, unclosed fences and unknown contexts", (t) => {
	for (const [markdown, error] of [
		["# Just prose", /No checked TypeScript examples/],
		["```typescript check\nconst unfinished = 1;", /Unclosed checked TypeScript fence/],
		["```ts check\nconst ok = 1;\n```\n```ts check typo\nfoo();\n```", /example\.md\(4,1\).*Unknown example context: typo/],
	]) {
		const result = check(t, markdown);
		assert.notEqual(result.status, 0);
		assert.match(result.output, error);
	}
});
