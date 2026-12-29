// Read the default store's derived indexes only. No conversation host,
// extensions, log replay, or writer acquisition is needed for browsing.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createIrohRemoteProjectionSanitizer } from "./src/core/remote/iroh/sanitizer.ts";
import { getReviewDiscussionLink } from "./src/core/review-discussion-link.ts";
import { findSessionLocation, getDefaultSessionDirPath, listSessionLocations } from "./src/core/session-manager.ts";
import { acquireSharedSQLiteSessionStore, SESSION_STORE_DATABASE_FILENAME } from "./src/core/session-store/index.ts";

process.execArgv = ["--conditions=volt-source"];
const { scope, params, history } = JSON.parse(readFileSync(0, "utf8"));
const { root, excludeRoots, excludeIds } = scope;
const agent = process.env.VOLT_CODING_AGENT_DIR;
const directory = getDefaultSessionDirPath(agent);
const managed = join(agent, "worktrees");
const excluded = new Set(excludeIds);
const roots = [...excludeRoots, managed, join(realpathSync.native(agent), "worktrees")];
if (existsSync(managed)) roots.push(realpathSync.native(managed));
const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath: root, additionalRedactedPaths: [managed] });
const changes = new Map(Object.entries(history.changes));
const bindings = new Map(Object.entries(history.bindings));

function inside(base, cwd) {
	const path = relative(base, cwd);
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function visible(info) {
	return (
		!excluded.has(info.id) &&
		isAbsolute(info.cwdKey) &&
		resolve(info.cwdKey) === info.cwdKey &&
		inside(root, info.cwdKey) &&
		!roots.some((path) => inside(path, info.cwdKey))
	);
}

function title(text) {
	return Array.from(sanitizer.sanitizeText(text)).slice(0, 160).join("");
}

async function read() {
	if (!existsSync(join(directory, SESSION_STORE_DATABASE_FILENAME))) return { rows: [], hasMore: false };
	const lease = await acquireSharedSQLiteSessionStore(directory);
	try {
		let page = [];
		let hasMore = false;
		if (params.sessionIds) {
			// Exact lookup includes message-free durable sessions, unlike the browser.
			for (const id of params.sessionIds) {
				if (!/^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?$/.test(id)) continue;
				const info = await findSessionLocation(directory, id);
				if (info && visible(info)) page.push(info);
			}
		} else {
			const stored = (await listSessionLocations(directory, [root])).filter(visible);
			stored.sort((a, b) => (b.modified.getTime() || 0) - (a.modified.getTime() || 0) || a.id.localeCompare(b.id));
			const start = Number(params.cursor ?? 0);
			const end = params.limit === undefined ? stored.length : start + params.limit;
			page = stored.slice(start, end);
			hasMore = end < stored.length;
		}
		const rows = [];
		for (const info of page) {
			const item = {
				startingGitContext: info.startingGitContext,
				changeContext: changes.get(bindings.get(info.id)),
			};
			if (!params.sessionIds) {
				Object.assign(item, {
					createdAt: new Date(info.created.getTime() || 0).toISOString(),
					modifiedAt: new Date(info.modified.getTime() || 0).toISOString(),
					messageCount: info.messageCount,
					origin: info.origin,
					reviewDiscussion: await getReviewDiscussionLink(info.ref),
					workingDirectory: relative(root, info.cwdKey).split(sep).join("/") || undefined,
					firstMessage: title(info.firstMessage),
					sessionName: info.name === undefined ? undefined : title(info.name),
				});
			}
			rows.push({ reference: info.ref, cwdKey: info.cwdKey, item: sanitizer.sanitizeValue(item) });
		}
		return { rows, hasMore };
	} finally {
		await lease.release();
	}
}

process.stdout.write(JSON.stringify(await read()));
