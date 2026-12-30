// Read-only driver shared by local lookup, phone admission and browsing. No
// migrations, writes or placement decisions. Each lookup uses one snapshot.
import { createHash } from "node:crypto";
import { existsSync as indexExists } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as sameRecord } from "node:util";

export function openSessionIndex(path) {
	const url = pathToFileURL(path);
	url.search = indexExists(`${path}-wal`) ? "?mode=ro" : "?mode=ro&immutable=1";
	const db = new DatabaseSync(url, { readOnly: true, timeout: 100, allowExtension: false });
	try {
		db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN DEFERRED TRANSACTION");
		const version = db.prepare("PRAGMA user_version").get().user_version;
		// Canonical column order and v6 DDL digest from core/session-store/schema-migration.ts.
		const expected = "sha256:093c91952e499cde3b3a132a6b54bafe6d1200b6766d1f25a2f3d5e7f56a1057";
		const schema = db.prepare(
			"SELECT name, sql, tbl_name AS tableName, type FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name LIMIT 128",
		).all();
		const digest = `sha256:${createHash("sha256").update(JSON.stringify(schema)).digest("hex")}`;
		const metadata = Object.fromEntries(db.prepare("SELECT key, substr(value_json,1,1024) AS value FROM store_metadata LIMIT 6")
			.all().map(({ key, value }) => [key, JSON.parse(value)]));
		if (version !== 6 || digest !== expected || Object.keys(metadata).length !== 5 ||
			metadata.schema_version !== version || metadata.schema_id !== "volt-session-store-v6" || metadata.schema_digest !== digest)
			throw Error("Unsupported session index");
		const location = db.prepare(`SELECT id AS sessionId, session_generation AS sessionGeneration, cwd, cwd_key AS cwdKey,
			created_at AS createdAt FROM sessions JOIN session_cwd_index ON session_id=id
			WHERE id=? AND length(cwd)<=8192 AND length(cwd_key)<=8192`);
		return {
			lookup(sessionId, runId) {
				const row = location.get(sessionId);
				if (!row) return undefined;
				const result = { ...row, storeId: metadata.store_id, createdAt: Date.parse(row.createdAt) };
				if (runId !== undefined) result.member = reviewMembership(db, result, runId);
				return result;
			},
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

// Match the summary and the read-only index across their separate snapshots.
// Before first reuse there are no review bindings yet. For browsing, the host
// supplies each eligible default ID or its stronger, generation-qualified ref.
export function ordinaryLog(member, log, bindings) {
	return member?.kind === "ordinary" && member.cwd === log.cwd && log.cwd === log.cwdKey &&
		member.sessionId === log.ref.sessionId && member.sessionGeneration === log.ref.sessionGeneration &&
		member.storeId === log.ref.storeId && (bindings === undefined ||
			bindings.some((ref) => ref === log.ref.sessionId || sameRecord(ref, log.ref)));
}

// The indexes corroborate the host's own alias/link, never a displayed run
// or a shared directory. An empty selector looks for a derived PR log; a
// specific run also accepts its canonical source (for findings-chat opens).
export function reviewMembership(db, row, runId) {
	const { sessionId, sessionGeneration, storeId, cwd } = row;
	if (cwd !== row.cwdKey) return undefined;
	const member = { sessionId, sessionGeneration, storeId };
	// Classification is not placement. The host separately checks the binding
	// and, for disposable paths, the checkout's lifetime.
	if (runId === "" && !db.prepare(`SELECT 1 FROM entries WHERE session_id=?
		AND entry_type IN ('pr_review_binding','review_alias','review_discussion_link') LIMIT 1`).get(sessionId)) {
		return { ...member, kind: "ordinary", cwd, createdAt: row.createdAt };
	}
	const binding = db.prepare(`SELECT payload_json FROM entries WHERE session_id=? AND entry_type='pr_review_binding'
		AND is_host_only=1 AND length(CAST(payload_json AS BLOB))<=65536`);
	const placementOf = (id) => JSON.parse(binding.get(id)?.payload_json ?? "null")?.placement;
	const anchor = db.prepare(`SELECT r.session_id AS sessionId, r.session_generation AS sessionGeneration
		FROM review_run_index r JOIN sessions s ON s.id=r.session_id AND s.session_generation=r.session_generation
		JOIN session_cwd_index c ON c.session_id=s.id WHERE r.run_id=? AND s.cwd=? AND c.cwd_key=?`);
	if (runId) {
		const source = anchor.get(runId, cwd, cwd);
		if (source?.sessionId === sessionId && source.sessionGeneration === sessionGeneration)
			return { ...member, kind: "source", source, runId, placement: placementOf(sessionId) };
	}
	const records = db.prepare(`SELECT entry_type AS kind, ordinal, json_extract(payload_json,'$.runId') AS runId,
		json_extract(payload_json,'$.source.sessionId') AS sourceId,
		json_extract(payload_json,'$.source.sessionGeneration') AS sourceGeneration,
		json_extract(payload_json,'$.discussionId') AS discussionId, json_extract(payload_json,'$.findingId') AS findingId
		FROM entries WHERE session_id=? AND entry_type IN ('review_alias','review_discussion_link') AND is_host_only=1
		AND (?='' OR json_extract(payload_json,'$.runId')=?) LIMIT 64`);
	for (const record of records.iterate(sessionId, runId, runId)) {
		const source = anchor.get(record.runId, cwd, cwd);
		if (!source || source.sessionId === sessionId || source.sessionId !== record.sourceId ||
			source.sessionGeneration !== record.sourceGeneration) continue;
		const placement = placementOf(source.sessionId);
		if ((!runId && !placement) || (placement && placement.cwd !== cwd)) continue;
		if (record.kind === "review_alias") {
			if (!sameRecord(placementOf(sessionId), placement)) continue;
			return { ...member, kind: "alias", source, runId: record.runId, placement };
		}
		if (record.ordinal !== 1 || !db.prepare(`SELECT 1 FROM review_discussion_index WHERE child_session_id=?
			AND child_session_generation=? AND session_id=? AND session_generation=? AND run_id=? AND discussion_id=? AND finding_id=?`)
			.get(sessionId, sessionGeneration, source.sessionId, source.sessionGeneration, record.runId, record.discussionId, record.findingId)) continue;
		return { ...member, kind: "discussion", source, runId: record.runId, placement };
	}
	return undefined;
}
