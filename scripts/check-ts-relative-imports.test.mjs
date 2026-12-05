import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "check-ts-relative-imports.mjs");

function runCheck(files) {
	const root = mkdtempSync(join(tmpdir(), "volt-ts-imports-"));
	try {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), content);
		}
		return spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("reports relative .js specifiers in every import form", () => {
	const result = runCheck({
		"src/a.ts": [
			'import { a } from "./a.js";',
			"export * from '../b.js?raw';",
			"const c = import(`./c.js#hash`);",
			'type D = import("./d.js").D;',
		].join("\n"),
	});
	assert.equal(result.status, 1);
	const reported = result.stderr
		.split("\n")
		.filter((line) => line.startsWith("  "))
		.map((line) => line.trim().replaceAll("\\", "/"));
	assert.deepEqual(reported, [
		"src/a.ts:1:19: ./a.js",
		"src/a.ts:2:15: ../b.js?raw",
		"src/a.ts:3:18: ./c.js#hash",
		"src/a.ts:4:17: ./d.js",
	]);
});

test("ignores look-alike text, other specifiers, declaration files, and ignored directories", () => {
	const result = runCheck({
		"src/ok.ts": [
			'import { a } from "./a.ts";',
			'import pkg from "pkg/index.js";',
			'// import { b } from "./b.js";',
			'const message = "see \'./c.js\' for details";',
		].join("\n"),
		"src/types.d.ts": 'export * from "./types.js";\n',
		"node_modules/pkg/index.ts": 'export * from "./index.js";\n',
		"dist/out.ts": 'export * from "./out.js";\n',
	});
	assert.equal(result.stderr, "");
	assert.equal(result.status, 0);
});
