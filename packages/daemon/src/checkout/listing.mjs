// Embedded after index.mjs. Look up only already-bound ids, including durable
// logs without messages. An unavailable store or a changed log is not evidence.
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { sessionCwdKey } from "./src/core/session-store/schema-migration.ts";
import { isPathInside } from "./src/daemon/workspace-directory.ts";
import { worktreePathSpellings } from "./src/daemon/worktree-path.ts";

const agent = process.env.VOLT_CODING_AGENT_DIR;
const defaultStore = join(agent, "sessions");
const indexes = new Map();
function lookup(directory, id) {
	try {
		if (!indexes.has(directory)) {
			indexes.set(directory, undefined);
			const file = join(directory, "sessions.sqlite");
			if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) indexes.set(directory, openSessionIndex(file));
		}
		const row = indexes.get(directory)?.lookup(id);
		if (row?.sessionId === id && Number.isSafeInteger(row.createdAt) && isAbsolute(row.cwdKey) && resolve(row.cwdKey) === row.cwdKey) return row;
	} catch {
		// Another store can still corroborate a different binding.
	}
}

// worktreeBindings(..., "list"): evidence against one store never disproves
// a qualified binding in another. A fresh but unbound namesake is not adopted.
function staleBindings(record) {
	const stale = new Set();
	const defaults = new Set(record.defaultSessionIds);
	const root = sessionCwdKey(record.path);
	for (const id of record.sessionIds) {
		const row = lookup(defaultStore, id);
		if (row && row.createdAt < record.createdAt && isPathInside(root, row.cwdKey)) {
			stale.add(id);
			defaults.delete(id);
		}
	}
	const custom = record.customSessionRefs ?? [];
	const roots = custom.length ? worktreePathSpellings(agent, record.path) : [];
	const staleCustom = new Set();
	for (const ref of custom) {
		const row = lookup(ref.sessionDirectory, ref.sessionId);
		if (row && row.storeId === ref.storeId && row.sessionGeneration === ref.sessionGeneration &&
			row.createdAt < record.createdAt && roots.some((path) => isPathInside(path, row.cwdKey))) {
			stale.add(ref.sessionId);
			staleCustom.add(`${ref.storeId}\0${ref.sessionId}`);
		}
	}
	for (const id of defaults) stale.delete(id);
	for (const ref of custom) {
		if (!staleCustom.has(`${ref.storeId}\0${ref.sessionId}`)) stale.delete(ref.sessionId);
	}
	return [...stale];
}

try {
	const records = JSON.parse(readFileSync(0, "utf8"));
	process.stdout.write(JSON.stringify(records.map(staleBindings)));
} finally {
	for (const index of indexes.values()) index?.close();
}
