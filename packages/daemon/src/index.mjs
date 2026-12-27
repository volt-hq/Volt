// Read-only driver for the session worker's Node runtime. No migrations, writes or placement decisions.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [, path, sessionId] = process.argv;
const url = pathToFileURL(path);
url.search = existsSync(`${path}-wal`) ? "?mode=ro" : "?mode=ro&immutable=1";
const db = new DatabaseSync(url, { readOnly: true, timeout: 100, allowExtension: false });
try {
	db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN DEFERRED TRANSACTION");
	const version = db.prepare("PRAGMA user_version").get().user_version;
	// Canonical column order and v6 DDL digest from core/session-store/schema-migration.ts.
	const expected = "sha256:093c91952e499cde3b3a132a6b54bafe6d1200b6766d1f25a2f3d5e7f56a1057";
	const schema = db
		.prepare(
			"SELECT name, sql, tbl_name AS tableName, type FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type,name LIMIT 128",
		)
		.all();
	const digest = `sha256:${createHash("sha256").update(JSON.stringify(schema)).digest("hex")}`;
	const metadata = Object.fromEntries(
		db
			.prepare("SELECT key, substr(value_json,1,1024) AS value FROM store_metadata LIMIT 6")
			.all()
			.map(({ key, value }) => [key, JSON.parse(value)]),
	);
	if (
		version !== 6 ||
		digest !== expected ||
		Object.keys(metadata).length !== 5 ||
		metadata.schema_version !== version ||
		metadata.schema_id !== "volt-session-store-v6" ||
		metadata.schema_digest !== digest
	)
		throw Error("Unsupported session index");
	const row = db
		.prepare(`SELECT id AS sessionId, session_generation AS sessionGeneration, cwd, cwd_key AS cwdKey
		FROM sessions JOIN session_cwd_index ON session_id=id WHERE id=? AND length(cwd)<=8192 AND length(cwd_key)<=8192`)
		.get(sessionId);
	if (row) process.stdout.write(JSON.stringify({ ...row, storeId: metadata.store_id }));
} finally {
	db.close();
}
