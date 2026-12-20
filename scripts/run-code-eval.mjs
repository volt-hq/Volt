#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createFileSystemLayer, serverFS } from "typescript/fs";
import { API } from "typescript/sync";
import { parsePosixProcessTable } from "./benchmark-coding-agent-memory.mjs";
import { contexts } from "./docs-content-mapper/contexts.mjs";
import { parseRunCodeStatsArgs } from "./run-code-stats.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const file = resolve(root, "run-code-eval.ts");
const { prefix, suffix } = contexts.get("run_code");
const firstLine = prefix.split("\n").length - 1;
const usage = `Usage: node scripts/run-code-eval.mjs [--db <sessions.sqlite>] [--before <date>]
Check recorded run_code calls offline against the current script contract. No script execution.
Reads the local session store by default. Prints only aggregate JSON. See docs/code-mode-static-checks.md.
`;

// Only read failure text for script errors. The status is in the first text block, the stack in the last
// (an image can separate them). Never put a stored string, diagnostic message or source line in the report.
const resultsSql = `
SELECT session_id AS session, json_extract(payload_json, '$.message.toolCallId') AS id,
	json_extract(payload_json, '$.message.details.status') AS status,
	json_extract(payload_json, '$.message.details.failureKind') AS failure,
	CASE WHEN json_extract(payload_json, '$.message.details.failureKind') = 'script_error'
		THEN json_extract(payload_json, '$.message.content[0].text') END AS first,
	CASE WHEN json_extract(payload_json, '$.message.details.failureKind') = 'script_error'
		THEN json_extract(payload_json, '$.message.content[#-1].text') END AS last
FROM entries WHERE entry_type = 'message' AND timestamp < ?
	AND json_extract(payload_json, '$.message.role') = 'toolResult'
	AND json_extract(payload_json, '$.message.toolName') = 'run_code'`;

const callsSql = `
SELECT e.session_id AS session, json_extract(c.value, '$.id') AS id,
	CASE WHEN json_type(c.value, '$.arguments.code') = 'text' THEN json_extract(c.value, '$.arguments.code') END AS code
FROM entries e, json_each(e.payload_json, '$.message.content') c
WHERE e.entry_type = 'message' AND e.timestamp < ?
	AND json_extract(e.payload_json, '$.message.role') = 'assistant'
	AND CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.type') END = 'toolCall'
	AND json_extract(c.value, '$.name') = 'run_code'`;

// An uncaught SyntaxError (e.g. JSON.parse) is not an error parsing the script.
const failureKinds = new Map([
	["syntax error", "parseError"],
	["uncaught SyntaxError", "thrownSyntaxError"],
	["uncaught ToolCallError", "toolError"],
	["uncaught TypeError", "typeError"],
	["uncaught ReferenceError", "referenceError"],
]);

function failureEvidence({ failure, first, last }) {
	if (failure !== "script_error") return { kind: "otherFailure" };
	const status = /^Script failed after [^\n]+? \(\d+ tool calls?\): ([^\n]+)/.exec(first)?.[1];
	// render.ts puts the error just before the final call summary. Earlier output can itself include stacks.
	const blocks = String(last).split("\n\n");
	const summary = blocks.findLastIndex((block) => /^(?:Nested tool calls: |No tool calls were made\.)/.test(block));
	const error = summary > 0 ? blocks[summary - 1] : blocks.at(-1);
	const kind = failureKinds.get(status) ?? "otherScriptError";
	if (kind === "toolError" && error.startsWith("ToolCallError: Validation failed for tool ")) {
		return { kind: "toolValidationError" };
	}
	const frame = /\n +at (?:[^\n]*\()?script\.js:(\d+)(?::\d+)?\)?(?:\n|$)/.exec(error);
	return { kind, line: frame && Number(frame[1]) };
}

function corpus(path, before) {
	const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
	try {
		db.exec("BEGIN");
		const results = new Map();
		for (const result of db.prepare(resultsSql).iterate(before)) {
			if (result.status !== "completed" && result.status !== "failed") continue;
			const key = JSON.stringify([result.session, result.id]);
			const outcome = result.status === "completed" ? { kind: "completed" } : failureEvidence(result);
			results.set(key, results.has(key) ? null : outcome);
		}
		const calls = db.prepare(callsSql).all(before);
		const seen = new Set();
		for (const call of calls) {
			call.key = JSON.stringify([call.session, call.id]);
			if (seen.has(call.key)) results.set(call.key, null);
			seen.add(call.key);
		}
		const skipped = { missingCode: 0, missingResult: 0, ambiguous: 0 };
		const scripts = [];
		const sessions = new Set();
		for (const { session, id, key, code } of calls) {
			const outcome = results.get(key);
			if (code === null) skipped.missingCode++;
			else if (typeof id !== "string" || !id || outcome === undefined) skipped.missingResult++;
			else if (outcome === null) skipped.ambiguous++;
			else {
				sessions.add(session);
				scripts.push({ code, ...outcome });
			}
		}
		return { scripts, calls: calls.length, sessions: sessions.size, skipped };
	} finally {
		db.close();
	}
}

// Allow lookups needed by the trusted empty wrapper, then refuse new paths (including imports in a script).
// Temporary editor updates are in memory and always branch from the same trusted snapshot.
function compilerHost() {
	let locked = false;
	function lookup(missing) {
		const known = new Set();
		return (path) => {
			if (!locked) known.add(path);
			return known.has(path) ? serverFS.useOS : missing;
		};
	}
	const api = new API({
		cwd: root,
		runExternalCode: false,
		fs: {
			fileExists: lookup(false),
			directoryExists: lookup(false),
			getAccessibleEntries: lookup({ files: [], directories: [] }),
			readFile: lookup(undefined),
			realpath: lookup(serverFS.identity),
			stat: lookup(undefined),
			writeFile: serverFS.error,
			removeFile: serverFS.error,
		},
	});
	return {
		api,
		lock() {
			locked = true;
		},
	};
}

// The sync API starts a separate native compiler. Exclude the ps sampler itself and don't substitute Node RSS.
function compilerMiB() {
	if (process.platform !== "linux" && process.platform !== "darwin") return null;
	const ps = spawnSync("ps", ["-Ao", "pid=,ppid=,rss="], { encoding: "utf8", timeout: 5000 });
	if (ps.status !== 0) return null;
	const children = parsePosixProcessTable(ps.stdout).filter((row) => row.ppid === process.pid && row.pid !== ps.pid);
	return children.length === 1 ? Math.round(children[0].rssBytes / 1024 ** 2) : null;
}

function counts() {
	return { total: 0, flagged: 0, syntax: 0, withFrame: 0, sameLine: 0, syntaxSameLine: 0 };
}

function record(group, line, diagnostics, syntax) {
	group.total++;
	if (diagnostics.length) group.flagged++;
	if (syntax.length) group.syntax++;
	if (!line) return;
	group.withFrame++;
	const sameLine = (diagnostic) => diagnostic.startPosition?.line === firstLine + line - 1;
	if (diagnostics.some(sameLine)) group.sameLine++;
	if (syntax.some(sameLine)) group.syntaxSameLine++;
}

function evaluate(scripts) {
	const start = performance.now();
	const { api, lock } = compilerHost();
	try {
		const config = api.parseConfigFile(resolve(root, "tsconfig.json"));
		if (config.errors.length) throw new Error("Invalid compiler configuration");
		const base = api.createSnapshot({
			createPrograms: [{ rootFiles: [file], compilerOptions: config.options }],
			fileSystem: createFileSystemLayer([[file, prefix + suffix]]),
		});
		const program = base.operation.createdPrograms[0];
		if (program.getSyntacticDiagnostics(file).length || program.getSemanticDiagnostics(file).length) {
			throw new Error("Invalid script wrapper");
		}
		lock();
		const startupMs = Math.round(performance.now() - start);
		return measure(scripts, startupMs, (code) => {
			let result;
			api.runWithTemporaryFileUpdate(base, file, prefix + code + suffix, (snapshot) => {
				const current = snapshot.getProgram(program.id);
				const syntax = current.getSyntacticDiagnostics(file);
				result = { syntax, diagnostics: [...syntax, ...current.getSemanticDiagnostics(file)] };
			});
			return result;
		});
	} finally {
		api.close(); // Also disposes the base snapshot.
	}
}

function measure(scripts, startupMs, check) {
	const completed = counts();
	const failed = counts();
	const failures = {};
	const codes = {};
	const times = [];
	const startupMiB = compilerMiB();
	let sampledMaxMiB = startupMiB;
	for (const { code, kind, line } of scripts) {
		const then = performance.now();
		const { syntax, diagnostics } = check(code);
		times.push(performance.now() - then);
		const success = kind === "completed";
		record(success ? completed : failed, line, diagnostics, syntax);
		if (!success) record((failures[kind] ??= counts()), line, diagnostics, syntax);
		for (const number of new Set(diagnostics.map((diagnostic) => diagnostic.code))) {
			const entry = (codes[`TS${number}`] ??= { completed: 0, failed: 0 });
			entry[success ? "completed" : "failed"]++;
		}
		if (times.length % 100 === 0 || times.length === scripts.length) {
			const rss = compilerMiB();
			if (rss !== null) sampledMaxMiB = Math.max(sampledMaxMiB ?? 0, rss);
		}
	}
	times.sort((a, b) => a - b);
	const percentile = (p) => (times.length ? Number(times[Math.ceil(times.length * p) - 1].toFixed(2)) : null);
	const compiler = { startupMs, warmP50Ms: percentile(0.5), warmP95Ms: percentile(0.95), startupMiB, sampledMaxMiB };
	return { completed, failed, failures, codes, compiler };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		const { values } = parseArgs({
			options: { db: { type: "string" }, before: { type: "string" }, help: { type: "boolean", short: "h" } },
		});
		if (values.help) process.stdout.write(usage);
		else {
			const before = new Date(values.before ?? Date.now()).toISOString();
			const { scripts, ...sample } = corpus(values.db ?? parseRunCodeStatsArgs([]).db, before);
			const report = { ...sample, ...evaluate(scripts) };
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		}
	} catch {
		// SQLite and compiler errors may contain private paths or source. Do not serialize them.
		process.stderr.write(`Evaluation failed. Check the arguments, session store and compiler setup.\n${usage}`);
		process.exitCode = 1;
	}
}
