import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SESSION_STORE_SCHEMA_SQL } from "../../coding-agent/src/core/session-store/schema.ts";
import { ordinaryLog, reviewMembership } from "../src/index.mjs";

test("an ordinary log must agree with both the store snapshot and its exact indexed checkout", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec(SESSION_STORE_SCHEMA_SQL);
	const ref = { sessionId: "saved", sessionGeneration: "original", storeId: "store", sessionDirectory: "sessions" };
	const log = { ref, cwd: "review/sub", cwdKey: "review/sub" };
	const row = { ...ref, cwd: log.cwd, cwdKey: log.cwdKey };
	const member = reviewMembership(db, row, "");
	assert.equal(ordinaryLog(member, log), true);
	assert.equal(ordinaryLog(member, log, [ref.sessionId]), true);
	assert.equal(ordinaryLog(member, log, [ref]), true);
	assert.equal(ordinaryLog(member, log, []), false);
	assert.equal(ordinaryLog(member, log, ["other"]), false);
	assert.equal(ordinaryLog(undefined, log), false);
	for (const key of ["sessionId", "sessionGeneration", "storeId"]) {
		const changed = { ...ref, [key]: "different" };
		assert.equal(ordinaryLog(member, { ...log, ref: changed }, [changed.sessionId]), false);
		assert.equal(ordinaryLog(member, log, [changed]), false);
	}
	assert.equal(ordinaryLog(member, { ...log, cwd: "other" }), false);
	assert.equal(ordinaryLog(member, { ...log, cwdKey: "other" }), false);
	assert.equal(reviewMembership(db, { ...row, cwdKey: "other" }, ""), undefined);
	assert.equal(reviewMembership(db, row, "not-a-run"), undefined);
});

test("only reciprocal host records can derive review placement from a source", (t) => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec(SESSION_STORE_SCHEMA_SQL);
	const source = { sessionId: "source", sessionGeneration: "source-gen" };
	const placement = { cwd: "review", worktreeId: "tree" };
	const row = (sessionId) => ({ sessionId, sessionGeneration: `${sessionId}-gen`, cwd: "review", cwdKey: "review", storeId: "store" });
	for (const id of ["source", "alias", "child", "other"]) {
		db.prepare(`INSERT INTO sessions (id,session_generation,format_version,cwd,created_at,updated_at) VALUES (?,?,1,'review','now','now')`)
			.run(id, row(id).sessionGeneration);
		db.prepare("INSERT INTO session_cwd_index VALUES (?, 'review')").run(id);
	}
	db.exec("INSERT INTO review_run_index VALUES ('run','source','source-gen','source','source-gen')");
	const record = (id, ordinal, type, payload) => db.prepare(`INSERT INTO entries
		(session_id,entry_id,ordinal,entry_type,timestamp,is_host_only,payload_json) VALUES (?,?,?,?,'now',1,?)`)
		.run(id, type, ordinal, type, JSON.stringify(payload));
	const member = (id, run = "") => reviewMembership(db, row(id), run);
	record("source", 1, "pr_review_binding", { placement });
	assert.equal(member("source", "run").kind, "source");
	assert.equal(member("source"), undefined);
	assert.equal(member("other").kind, "ordinary");
	record("alias", 1, "review_alias", { source, runId: "run" });
	assert.equal(member("alias"), undefined);
	record("alias", 2, "pr_review_binding", { placement });
	assert.deepEqual(member("alias").placement, placement);
	assert.equal(member("alias", "other-run"), undefined);
	db.exec(`UPDATE entries SET payload_json=json_set(payload_json,'$.placement.worktreeId','other') WHERE session_id='alias' AND entry_type='pr_review_binding'`);
	assert.equal(member("alias"), undefined);
	record("child", 1, "review_discussion_link", { source, runId: "run", discussionId: "d", findingId: "f" });
	assert.equal(member("child"), undefined);
	db.exec("INSERT INTO review_discussion_index VALUES ('d',1,'run','wrong','source','source-gen','child','child-gen','request')");
	assert.equal(member("child"), undefined);
	db.exec("UPDATE review_discussion_index SET finding_id='f'");
	assert.equal(member("child").kind, "discussion");
	db.exec("UPDATE session_cwd_index SET cwd_key='elsewhere' WHERE session_id='source'");
	assert.equal(member("child"), undefined);
	db.exec("DELETE FROM sessions WHERE id='source'");
	assert.equal(member("child"), undefined);
});
