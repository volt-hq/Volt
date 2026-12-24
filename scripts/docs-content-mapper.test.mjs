import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const tsc = join(root, "node_modules/typescript/bin/tsc");

function check(t, content, fileName = "example.md") {
	const cwd = mkdtempSync(join(tmpdir(), "volt-docs-mapper-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
	writeFileSync(join(cwd, fileName), content);
	writeFileSync(
		join(cwd, "tsconfig.json"),
		JSON.stringify({
			extends: join(root, "tsconfig.docs.json"),
			compilerOptions: { typeRoots: [join(root, "node_modules/@types")] },
			files: [fileName],
			// Keep the ambient declarations but don't pull real session fixtures into every test.
			exclude: [join(root, "packages/coding-agent/test")],
		}),
	);
	const result = spawnSync(process.execPath, [tsc, "--runExternalCode", "--pretty", "false", "-p", "."], {
		cwd,
		encoding: "utf8",
		timeout: 300_000,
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

test("binds the ai client, model and context only in the requested ai context", (t) => {
	const result = check(t, [
		"```ts check ai_request",
		"context.messages.push(await client.complete(model, context));",
		"```",
		"```ts check ai_context",
		"const model = client.getModels()[0];",
		"await client.complete(model, context);",
		"```",
		"```ts check ai_model",
		"const context = { messages: [] };",
		"await client.complete(model, context);",
		"```",
		"```ts check ai_images",
		"await client.generateImages(model, { input: [] });",
		"```",
		"```ts check ai",
		"await client.complete(model, context);",
		"```",
		"```ts check ai_model",
		"await client.generateImages(model, { input: [] });",
		"```",
	].join("\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(16,23\): error TS2304:.*model/);
	assert.match(result.output, /example\.md\(16,30\): error TS2304:.*context/);
	assert.match(result.output, /example\.md\(19,29\): error TS2741:.*ImagesModel/);
	assert.equal(result.output.match(/error TS/g)?.length, 3, result.output);
});

test("binds the tui and editor only in the tui_editor context, beside an example's own TUI import", (t) => {
	const result = check(t, [
		"```ts check tui_editor",
		'import { type TUI, Text } from "@hansjm10/volt-tui";',
		"const same: TUI = tui;",
		"same.addChild(new Text(editor.getText()));",
		"tui.setFocus(editor);",
		"editor.setText(1);",
		"```",
		"```ts check",
		"tui.setFocus(editor);",
		"```",
	].join("\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(6,16\): error TS2345:.*number/);
	assert.match(result.output, /example\.md\(9,1\): error TS2304:.*tui/);
	assert.match(result.output, /example\.md\(9,14\): error TS2304:.*editor/);
	assert.equal(result.output.match(/error TS/g)?.length, 3, result.output);
});

test("binds the agent tool, client and model only in the requested agent context", (t) => {
	const result = check(t, [
		"```ts check agent_loop",
		"const name: string = readFileTool.name;",
		"client.streamSimple(model, { messages: [] });",
		"```",
		"```ts check agent_tool",
		"const name: number = readFileTool.name;",
		"client.streamSimple(model, { messages: [] });",
		"```",
	].join("\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(6,7\): error TS2322:.*number/);
	assert.match(result.output, /example\.md\(7,1\): error TS2304:.*client/);
	assert.match(result.output, /example\.md\(7,21\): error TS2304:.*model/);
	assert.equal(result.output.match(/error TS/g)?.length, 3, result.output);
});

test("checks run_code bodies with the script globals and allows top-level return", (t) => {
	const result = check(t, [
		"```typescript check run_code",
		"try {",
		'  const file = await tools.read({ path: "notes.txt" });',
		'  if (typeof file !== "string") return image(file);',
		'  await tools.write({ path: "copy.txt", content: file });',
		'  store("files", await tools.ls());',
		'  text(load("files"));',
		"} catch (error) {",
		"  if (error instanceof ToolCallError) console.warn(error.tool, error.kind);",
		"}",
		"```",
		"```ts check run_code",
		'const file = await tools.mcp["my-server"].get_file({ id: 1 });',
		"for (const ref of file.images) image(ref);",
		"return file.text.trim();",
		"```",
	].join("\n"));
	assert.equal(result.status, 0, result.output);
});

test("reports invalid script calls and projected values at their Markdown locations", (t) => {
	const result = check(t, [
		"```ts check run_code",
		'await tools.read({ file: "x" });',
		'await tools.jobs({ action: "list" });',
		'await tools.bash({ command: "ls", background: true });',
		'const result = await tools.bash({ command: "ls" });',
		"return result.stdout;",
		"```",
		"```ts check run_code",
		'const file = await tools.read({ path: "x" });',
		"return file.trim();",
		"```",
		"```ts check run_code",
		"const page = await tools.mcp.github.list();",
		"return page.structured.items;",
		"```",
		"```ts check",
		"tools.ls();",
		"```",
		"```ts check run_code",
		"await tools.read();",
		'await tools.mcp({ action: "describe" });',
		'const generated = await tools.image_gen({ prompt: "a pixel" });',
		"image(generated);",
		"```",
	].join("\r\n"));
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.md\(2,20\): error TS2353:.*file/);
	assert.match(result.output, /example\.md\(3,13\): error TS2339:.*jobs/);
	assert.match(result.output, /example\.md\(4,35\): error TS2322:.*true/);
	assert.match(result.output, /example\.md\(6,15\): error TS2339:.*stdout/);
	assert.match(result.output, /example\.md\(10,13\): error TS2339:.*trim/);
	assert.match(result.output, /example\.md\(14,8\): error TS18046:.*unknown/);
	assert.match(result.output, /example\.md\(17,1\): error TS2304:.*tools/);
	assert.match(result.output, /example\.md\(20,13\): error TS2554:/);
	assert.match(result.output, /example\.md\(21,13\): error TS2349:/);
	assert.match(result.output, /example\.md\(23,7\): error TS2345:.*CodeModeImageRef/);
	assert.equal(result.output.match(/error TS/g)?.length, 10, result.output);
});

test("checks a whole .voltcode body, including a final line comment without a newline", (t) => {
	const script = [
		'const path: string = "notes.txt";',
		"const file = await tools.read({ path });",
		'if (typeof file !== "string") return image(file);',
		"return file.trim(); // end of script",
	].join("\n");
	const result = check(t, script, "example.voltcode");
	assert.equal(result.status, 0, result.output);
});

test("reports .voltcode contract errors at the original script positions", (t) => {
	const script = [
		'const file = await tools.read({ path: "Résumé \u{1d49c}.txt" });',
		"return file.trim();",
	].join("\r\n");
	const result = check(t, script, "example.voltcode");
	assert.notEqual(result.status, 0);
	assert.match(result.output, /example\.voltcode\(2,13\): error TS2339:.*trim/);
	assert.equal(result.output.match(/error TS/g)?.length, 1, result.output);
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
