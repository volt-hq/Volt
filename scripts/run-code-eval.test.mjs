import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./run-code-eval.mjs", import.meta.url));

test("compares isolated scripts with recorded outcomes, without replay or raw data in the report", () => {
	const dir = mkdtempSync(join(tmpdir(), "private-eval-"));
	try {
		const path = join(dir, "sessions.sqlite");
		const db = new DatabaseSync(path);
		try {
			db.exec("CREATE TABLE entries (session_id TEXT, entry_type TEXT, timestamp TEXT, payload_json TEXT)");
			const insert = db.prepare("INSERT INTO entries VALUES (?, 'message', ?, ?)");
			const add = (session, message, date = "2026-01-01") =>
				insert.run(session, date, JSON.stringify({ message }));
			const calls = (session, codes, date) =>
				add(session, {
					role: "assistant",
					content: codes.map(([id, code]) => ({ type: "toolCall", id, name: "run_code", arguments: { code } })),
				}, date);
			const result = (session, toolCallId, details, text = "") =>
				add(session, {
					role: "toolResult", toolName: "run_code", toolCallId, details, content: [{ type: "text", text }],
				});
			const completed = { status: "completed" };
			const failed = { status: "failed", failureKind: "script_error" };
			calls("private-A", [
				["same", 'text((await tools.read({ path: "private-file" })).trim());'],
				["valid", 'const x = await tools.read({ path: "private-file" }); if (typeof x === "string") text(x.trim());'],
				["limit", "return 1;"],
				["no-result", "return 2;"],
				["running", "return 3;"],
				["missing", null],
				["duplicate", "return 4;"],
				["ambiguous-call", "return 5;"],
				["ambiguous-call", "return 6;"],
			]);
			result("private-A", "same", completed);
			result("private-A", "valid", completed);
			result("private-A", "limit", { status: "failed", failureKind: "timeout" });
			result("private-A", "running", { status: "running" });
			result("private-A", "missing", completed);
			result("private-A", "duplicate", completed);
			result("private-A", "duplicate", failed);
			result("private-A", "ambiguous-call", completed);
			calls("private-B", [
				["same", 'text("é");\r\nconst = 2;'],
				["data", 'await tools.read({ path: 1 }); await tools.read({ path: 2 });\nJSON.parse("bad");'],
				["external", 'await import("./packages/coding-agent/test/code-mode/run-code.test.ts");'],
				["unknown", "text(privateIdentifier);"],
				["invalid", "await tools.read({});"],
			]);
			result("private-B", "same", failed, [
				"Script failed after 1ms (0 tool calls): syntax error",
				"SyntaxError: private-error\n    at script.js:2:7",
				"No tool calls were made.",
			].join("\n\n"));
			result("private-B", "data", failed, [
				"Script failed after 1ms (2 tool calls): uncaught SyntaxError",
				"earlier output\n    at script.js:1:1",
				"SyntaxError: private-error\n    at f (script.js:2:5)",
				"Nested tool calls: 2 (2 completed). Completed calls were not undone.",
			].join("\n\n"));
			result("private-B", "external", failed, "Script failed after 1ms (0 tool calls): uncaught Error");
			result("private-B", "unknown", failed, [
				"Script failed after 1ms (0 tool calls): uncaught ReferenceError",
				"ReferenceError: privateIdentifier\n    at script.js:1:6",
			].join("\n\n"));
			result("private-B", "invalid", failed, [
				"Script failed after 1ms (1 tool call): uncaught ToolCallError",
				'ToolCallError: Validation failed for tool "read": private-error',
				"Nested tool calls: 1 (1 failed).",
			].join("\n\n"));
			calls("private-C", [["future", "return 5;"]], "2027-01-01");
		} finally {
			db.close();
		}
		const run = spawnSync(process.execPath, [script, "--db", path, "--before", "2026-02-01"], { encoding: "utf8" });
		assert.equal(run.status, 0, run.stderr);
		assert.doesNotMatch(run.stdout + run.stderr, /private-|privateIdentifier|tools\.read|script\.js/);
		const report = JSON.parse(run.stdout);
		assert.equal(report.calls, 14);
		assert.equal(report.sessions, 2);
		assert.deepEqual(report.skipped, { missingCode: 1, missingResult: 2, ambiguous: 3 });
		assert.equal(report.completed.total, 2);
		assert.equal(report.completed.flagged, 1);
		assert.equal(report.completed.syntax, 0);
		assert.equal(report.failed.total, 6);
		assert.equal(report.failed.flagged, 5);
		assert.equal(report.failed.syntax, 1);
		assert.equal(report.failures.parseError.syntaxSameLine, 1);
		assert.equal(report.failures.thrownSyntaxError.withFrame, 1);
		assert.equal(report.failures.thrownSyntaxError.sameLine, 0);
		assert.equal(report.failures.toolValidationError.flagged, 1);
		assert.equal(report.failures.referenceError.sameLine, 1);
		assert.equal(report.failures.otherFailure.flagged, 0);
		assert.equal(report.codes.TS2339.completed, 1);
		assert.equal(report.codes.TS2322.failed, 1);
		assert.equal(report.codes.TS2307.failed, 1);
		assert.ok(report.compiler.startupMs > 0);
		assert.ok(report.compiler.warmP95Ms >= report.compiler.warmP50Ms);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("does not echo private database paths on failure", () => {
	const run = spawnSync(process.execPath, [script, "--db", "missing-private-database.sqlite"], { encoding: "utf8" });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /Evaluation failed/);
	assert.doesNotMatch(run.stdout + run.stderr, /missing-private-database/);
});
