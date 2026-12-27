// Keep session discovery with the store that owns cwd indexing and generation
// semantics. Only open existing databases in this development profile.
import { lstatSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { getDefaultSessionDirPath, listSessionLocations, SessionManager } from "./src/core/session-manager.ts";
import { SESSION_STORE_DATABASE_FILENAME, SQLiteSessionStoreClient } from "./src/core/session-store/index.ts";
import { foldWorkDirectory } from "./src/core/work-directory.ts";

process.execArgv = ["--conditions=volt-source"];
const profile = realpathSync.native(process.env.VOLT_CODING_AGENT_DIR);
const record = JSON.parse(process.argv[1]);
const store = getDefaultSessionDirPath(profile);
function databaseExists(directory) {
	if (!directory.startsWith(profile + sep)) throw Error("session_directory");
	const entry = lstatSync(join(directory, SESSION_STORE_DATABASE_FILENAME), { throwIfNoEntry: false });
	if (!entry) return false;
	if (!entry.isFile() || realpathSync.native(directory) !== directory) throw Error("session_directory");
	return true;
}

const present = databaseExists(store);
if (!present && record.defaultSessionIds?.length) throw Error("session_directory");
const sessions = present ? await listSessionLocations(store, [record.path], { includeMessageFreeDurable: true }) : [];
const directories = new Set(sessions.map((session) => session.cwdKey));
const bindings = new Set(record.sessionIds);
const defaults = new Set(record.defaultSessionIds);
const located = new Set(defaults);
for (const id of defaults) if (!bindings.has(id)) throw Error("session_directory");
for (const { id } of sessions) {
	located.add(id);
	// A prior ID-only binding doesn't prove which store it came from.
	if (!bindings.has(id)) defaults.add(id);
	bindings.add(id);
}
async function storedSummary(ref) {
	if (!databaseExists(ref.sessionDirectory)) throw Error("session_directory");
	const client = await SQLiteSessionStoreClient.open(ref.sessionDirectory);
	try {
		if (client.info.storeId !== ref.storeId) throw Error("session_directory");
		const summary = await client.findSessionSummaryById(ref.sessionId);
		// A confirmed deletion in the original store accounts for the binding.
		if (summary && summary.sessionGeneration !== ref.sessionGeneration) throw Error("session_directory");
		return summary;
	} finally {
		await client.close();
	}
}
for (const ref of record.customSessionRefs ?? []) {
	if (!record.sessionIds.includes(ref.sessionId)) throw Error("session_directory");
	const summary = await storedSummary(ref);
	if (summary) directories.add(summary.cwdKey);
	located.add(ref.sessionId);
}
const creator = record.createdBySessionRef;
if (creator && (await storedSummary(creator))) {
	const session = await SessionManager.openReadOnly(creator);
	try {
		const working = foldWorkDirectory(session.getBranch());
		if (working?.worktreeRoot === record.path) directories.add(working.path);
	} finally {
		await session.closePersistence();
	}
}
for (const id of bindings) if (!located.has(id)) throw Error("session_directory");
process.stdout.write(
	JSON.stringify({ sessionIds: [...bindings], defaultSessionIds: [...defaults], directories: [...directories] }),
);
