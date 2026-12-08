import type * as crypto from "node:crypto";
import type * as fs from "node:fs";
import type * as sqlite from "node:sqlite";
import type * as url from "node:url";
import type * as threads from "node:worker_threads";

export interface AuditSnapshotOptions {
	path: string;
	schemaSql: string;
	/** The supported store schema's id and version; any other store is unsupported. */
	schemaId: string;
	schemaVersion: number;
	/** Canonical ISO window: only entries recorded at `since` or later and before `until` are read. */
	since: string;
	until: string;
	maxSessions: number;
	maxEntries: number;
	maxBytes: number;
	maxEntryBytes: number;
	/** Read only the sessions whose `session_cwd_index.cwd_key` is this canonical cwd; null reads every session. */
	cwdKey: string | null;
	/** The custom entry type recording deferred automatic checks; read with role `lspDeferredCheck`. */
	deferredCheckEntryType: string;
}

export interface AuditSession {
	id: string;
	cwd: string;
	createdAt: string;
	origin: string | null;
}

export interface AuditEntry {
	sessionId: string;
	ordinal: number;
	timestamp: string;
	role: string | null;
	toolName: string | null;
	toolCallId: string | null;
	lsp: string | null;
	calls: string[];
}

export interface AuditSnapshot {
	status: "ok" | "missing" | "busy" | "unsupported" | "corrupt" | "unreadable";
	sessions: AuditSession[];
	entries: AuditEntry[];
	scannedEntries: number;
	scannedBytes: number;
	oversizedEntries: number;
	limited: boolean;
	/** Timestamp of the newest window entry a limit left unread; every later entry was read. */
	truncatedAt: string | null;
}

/**
 * Self-contained worker body: stringified so npm bundles and SEA need no new
 * worker asset. Only Node built-ins are required inside this isolated reader.
 * Never import the normal store worker/initializer here.
 */
export function runLspAuditSnapshot(loadBuiltin: (name: string) => unknown): void {
	// Parameter injection keeps ESM bundlers from rewriting require to a
	// module-scoped helper that would not exist in the stringified worker.
	const { DatabaseSync } = loadBuiltin("node:sqlite") as typeof sqlite;
	const { createHash } = loadBuiltin("node:crypto") as typeof crypto;
	const { statSync, existsSync } = loadBuiltin("node:fs") as typeof fs;
	const { pathToFileURL } = loadBuiltin("node:url") as typeof url;
	const { workerData, parentPort } = loadBuiltin("node:worker_threads") as typeof threads;
	const options = workerData as AuditSnapshotOptions;
	const result: AuditSnapshot = {
		status: "ok",
		sessions: [],
		entries: [],
		scannedEntries: 0,
		scannedBytes: 0,
		oversizedEntries: 0,
		limited: false,
		truncatedAt: null,
	};
	let db: InstanceType<typeof DatabaseSync> | undefined;
	try {
		if (!existsSync(options.path)) {
			result.status = "missing";
			return;
		}
		const before = statSync(options.path);
		const hasWal = existsSync(`${options.path}-wal`);
		const hasShm = existsSync(`${options.path}-shm`);
		if (hasWal !== hasShm || existsSync(`${options.path}-journal`)) {
			result.status = "busy";
			return;
		}
		// A closed WAL database has no sidecars. Immutable mode avoids SQLite
		// creating them on a read-only open. Reject this snapshot if a writer
		// appears or the database changes while reading. Active WAL is never
		// opened immutable: its committed frames must participate in the read.
		const location = pathToFileURL(options.path);
		location.search = hasWal ? "?mode=ro" : "?mode=ro&immutable=1";
		db = new DatabaseSync(location, { readOnly: true, timeout: 50, allowExtension: false });
		db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN DEFERRED TRANSACTION");
		if (db.prepare("PRAGMA user_version").get()?.user_version !== options.schemaVersion) {
			result.status = "unsupported";
			return;
		}
		const schemaQuery =
			"SELECT type, name, tbl_name AS tableName, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name LIMIT 128";
		const schema = db.prepare(schemaQuery).all();
		const expected = new DatabaseSync(":memory:");
		try {
			expected.exec(options.schemaSql);
			if (JSON.stringify(schema) !== JSON.stringify(expected.prepare(schemaQuery).all())) {
				result.status = "unsupported";
				return;
			}
		} finally {
			expected.close();
		}
		const digest = `sha256:${createHash("sha256")
			.update(
				JSON.stringify(
					schema.map((row) => ({ name: row.name, sql: row.sql, tableName: row.tableName, type: row.type })),
				),
			)
			.digest("hex")}`;
		const metadata = new Map(
			db
				.prepare("SELECT key, substr(value_json, 1, 1024) AS value_json FROM store_metadata LIMIT 6")
				.all()
				.map((row) => [String(row.key), JSON.parse(String(row.value_json)) as unknown]),
		);
		const storeId = metadata.get("store_id");
		const createdAt = metadata.get("created_at");
		if (
			metadata.size !== 5 ||
			metadata.get("schema_id") !== options.schemaId ||
			metadata.get("schema_version") !== options.schemaVersion ||
			metadata.get("schema_digest") !== digest ||
			typeof storeId !== "string" ||
			storeId.length === 0 ||
			storeId.length > 512 ||
			storeId.includes("\0") ||
			typeof createdAt !== "string" ||
			!Number.isFinite(Date.parse(createdAt))
		) {
			result.status = "unsupported";
			return;
		}
		// Only entries recorded in the window are read, newest first, so the scan limits are spent on the
		// requested window and a truncated scan loses only its oldest part. An entry is appended after its
		// operation completes and clone copies keep their timestamps, so every copy of an operation completed
		// in the window is in it unless still unrecorded at `until`. A workspace audit selects its cwd's
		// sessions alone, so other workspaces never spend its scan limits.
		const scope =
			options.cwdKey === null
				? ""
				: "AND session_id IN (SELECT session_id FROM session_cwd_index WHERE cwd_key = ?) ";
		const window = db.prepare(
			`SELECT session_id AS sessionId, ordinal, timestamp, length(CAST(payload_json AS BLOB)) AS bytes FROM entries
			WHERE timestamp >= ? AND timestamp < ? ${scope}ORDER BY timestamp DESC, session_id, ordinal DESC LIMIT ?`,
		);
		const sessionRow = db.prepare(
			"SELECT id, substr(cwd, 1, 8192) AS cwd, created_at AS createdAt, origin FROM sessions WHERE id = ?",
		);
		const entry = db.prepare(`SELECT session_id AS sessionId, ordinal, timestamp,
			CASE WHEN entry_type = 'custom' AND json_extract(payload_json, '$.customType') = ?
			THEN 'lspDeferredCheck' ELSE json_extract(payload_json, '$.message.role') END AS role,
			json_extract(payload_json, '$.message.toolName') AS toolName,
			COALESCE(json_extract(payload_json, '$.message.toolCallId'), json_extract(payload_json, '$.data.toolCallId')) AS toolCallId,
			CASE WHEN length(COALESCE(json_extract(payload_json, '$.message.details.lsp'), json_extract(payload_json, '$.data.lsp'))) <= 4096
			THEN COALESCE(json_extract(payload_json, '$.message.details.lsp'), json_extract(payload_json, '$.data.lsp')) END AS lsp,
			CASE WHEN json_extract(payload_json, '$.message.role') = 'assistant' THEN
			(SELECT json_group_array(json_extract(value, '$.name')) FROM json_each(payload_json, '$.message.content')
			 WHERE json_extract(value, '$.type') = 'toolCall') ELSE '[]' END AS calls
			FROM entries WHERE session_id = ? AND ordinal = ?`);
		const sessions = new Map<string, AuditSession>();
		for (const row of window.iterate(
			options.since,
			options.until,
			...(options.cwdKey === null ? [] : [options.cwdKey]),
			options.maxEntries + 1,
		)) {
			const sessionId = String(row.sessionId);
			const bytes = Number(row.bytes);
			if (
				result.scannedEntries >= options.maxEntries ||
				result.scannedBytes + bytes > options.maxBytes ||
				(!sessions.has(sessionId) && sessions.size >= options.maxSessions)
			) {
				result.limited = true;
				result.truncatedAt = String(row.timestamp);
				break;
			}
			if (!sessions.has(sessionId)) {
				const session = sessionRow.get(sessionId);
				if (!session) continue;
				sessions.set(sessionId, session as unknown as AuditSession);
			}
			result.scannedEntries++;
			if (bytes > options.maxEntryBytes) {
				result.oversizedEntries++;
				continue;
			}
			result.scannedBytes += bytes;
			const value = entry.get(options.deferredCheckEntryType, sessionId, Number(row.ordinal));
			if (!value) continue;
			if (
				value.role === "toolResult" ||
				value.role === "assistant" ||
				value.role === "bashExecution" ||
				value.role === "lspDeferredCheck"
			) {
				result.entries.push({ ...value, calls: JSON.parse(String(value.calls)) } as unknown as AuditEntry);
			}
		}
		// Sessions with at least one entry read, not every session the window touches.
		result.sessions = [...sessions.values()];
		if (!hasWal) {
			const after = statSync(options.path);
			if (
				existsSync(`${options.path}-wal`) ||
				existsSync(`${options.path}-shm`) ||
				existsSync(`${options.path}-journal`) ||
				before.size !== after.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.ino !== after.ino
			)
				result.status = "busy";
		}
	} catch (error) {
		const extendedCode = (error as { errcode?: number }).errcode;
		const code = typeof extendedCode === "number" ? extendedCode & 0xff : undefined;
		result.status = code === 5 || code === 6 ? "busy" : code === 11 || code === 26 ? "corrupt" : "unreadable";
	} finally {
		if (db?.isTransaction) db.exec("ROLLBACK");
		db?.close();
		if (result.status !== "ok") {
			result.sessions = [];
			result.entries = [];
		}
		parentPort?.postMessage(result);
	}
}
