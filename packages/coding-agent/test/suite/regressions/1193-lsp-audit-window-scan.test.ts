import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { formatLspAudit } from "../../../src/cli/lsp-audit.ts";
import type { LspOperationMetadata } from "../../../src/core/lsp/outcome.ts";
import { auditLsp } from "../../../src/core/session-store/lsp-audit.ts";
import { initializeSessionStoreSchema, sessionCwdKey } from "../../../src/core/session-store/schema-migration.ts";

const roots: string[] = [];
const now = new Date("2026-12-07T00:00:00.000Z");
const since = "2026-12-01T00:00:00.000Z";

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function store() {
	const root = mkdtempSync(join(tmpdir(), "volt-lsp-audit-1193-"));
	roots.push(root);
	const cwd = join(root, "workspace");
	const sessionDir = join(root, "store");
	mkdirSync(cwd);
	mkdirSync(sessionDir);
	const db = new DatabaseSync(join(sessionDir, "sessions.sqlite"));
	initializeSessionStoreSchema(db);
	return { cwd, sessionDir, db };
}

function session(db: DatabaseSync, id: string, cwd: string, createdAt: string) {
	db.prepare(
		"INSERT INTO sessions (id, session_generation, format_version, cwd, created_at, updated_at) VALUES (?, ?, 5, ?, ?, ?)",
	).run(id, `${id}-generation`, cwd, createdAt, createdAt);
	db.prepare("INSERT INTO session_cwd_index (session_id, cwd_key) VALUES (?, ?)").run(id, sessionCwdKey(cwd));
}

function lspResult(db: DatabaseSync, sessionId: string, ordinal: number, timestamp: string, padding = "") {
	const lsp: LspOperationMetadata = {
		operationId: `${sessionId}-${ordinal}`,
		trigger: "explicit",
		action: "hover",
		completedAt: timestamp,
		outcome: "success",
		reason: "success",
		language: "typescript",
		server: "typescript",
		durationMs: 10,
		coldStartMs: 0,
		diagnosticCount: 0,
		resultCount: 1,
		freshness: "fresh",
		source: "pull",
	};
	const entry = {
		type: "message",
		id: `${sessionId}-${ordinal}`,
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: `${sessionId}-${ordinal}`,
			toolName: "lsp",
			content: [{ type: "text", text: padding }],
			details: { lsp },
			timestamp: Date.parse(timestamp),
		},
	};
	db.prepare(
		"INSERT INTO entries (session_id, entry_id, ordinal, entry_type, timestamp, is_host_only, payload_json) VALUES (?, ?, ?, 'message', ?, 0, ?)",
	).run(sessionId, entry.id, ordinal, timestamp, JSON.stringify(entry));
}

describe("issue #1193: lsp audit spends its scan budget on the requested window", () => {
	it("skips entries before the window, so older sessions cannot exhaust the byte budget", async () => {
		const { cwd, sessionDir, db } = store();
		// Older sessions sort first by id and alone exceed the byte budget.
		for (const id of ["a-old", "b-old", "c-old"]) {
			session(db, id, cwd, "2026-11-01T00:00:00.000Z");
			for (let ordinal = 1; ordinal <= 4; ordinal++)
				lspResult(db, id, ordinal, `2026-11-0${ordinal}T00:00:00.000Z`, "x".repeat(4096));
		}
		session(db, "z-recent", cwd, "2026-12-02T00:00:00.000Z");
		lspResult(db, "z-recent", 1, "2026-12-02T00:00:00.000Z");
		lspResult(db, "z-recent", 2, "2026-12-03T00:00:00.000Z");
		db.close();
		const report = await auditLsp({ cwd, sessionDir, now, since, limits: { maxBytes: 8192 } });
		expect(report.totals.operations).toBe(2);
		expect(report.coverage).toMatchObject({
			partial: false,
			sessionsScanned: 1,
			entriesScanned: 2,
			coveredSince: since,
			limitsReached: [],
		});
	});

	it("reads the window newest first and reports how far back a truncated scan reached", async () => {
		const { cwd, sessionDir, db } = store();
		session(db, "a", cwd, "2026-12-01T00:00:00.000Z");
		session(db, "b", cwd, "2026-12-01T00:00:00.000Z");
		lspResult(db, "a", 1, "2026-12-02T00:00:00.000Z");
		lspResult(db, "b", 1, "2026-12-04T00:00:00.000Z");
		lspResult(db, "a", 2, "2026-12-05T00:00:00.000Z");
		// Recorded at or after --until: never read.
		lspResult(db, "b", 2, "2026-12-06T00:00:00.000Z");
		db.close();
		const report = await auditLsp({
			cwd,
			sessionDir,
			since,
			until: "2026-12-06T00:00:00.000Z",
			limits: { maxEntries: 2 },
		});
		expect(report.totals.operations).toBe(2);
		expect(Object.keys(report.byDay).sort()).toEqual(["2026-12-04", "2026-12-05"]);
		expect(report.coverage).toMatchObject({
			partial: true,
			sessionsScanned: 2,
			entriesScanned: 2,
			coveredSince: "2026-12-02T00:00:00.001Z",
			limitsReached: ["scan"],
		});
		expect(formatLspAudit(report)).toContain(
			"Window read: 2026-12-02T00:00:00.001Z to 2026-12-06T00:00:00.000Z (newest first; older entries not read)",
		);
	});
});
