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
const { root, excludeRoots, trees } = scope;
const agent = process.env.VOLT_CODING_AGENT_DIR;
const directory = getDefaultSessionDirPath(agent);
const managed = join(agent, "worktrees");
const bindingsById = new Map();
const badgeIds = new Set();
for (const tree of trees) {
	for (const id of tree.badgeIds ?? []) badgeIds.add(id);
	for (const id of tree.sessionIds) {
		const bound = bindingsById.get(id);
		bindingsById.set(id, bound === undefined || bound === tree ? tree : null);
	}
}
const roots = [root, ...trees.filter((tree) => tree.id !== undefined).map((tree) => tree.path)];
const managedRoots = [managed, join(realpathSync.native(agent), "worktrees")];
if (existsSync(managed)) managedRoots.push(realpathSync.native(managed));
const sanitizer = createIrohRemoteProjectionSanitizer({
	workspacePath: root,
	additionalRedactedPaths: [...managedRoots, ...trees.map((tree) => tree.path)],
});
const changes = new Map(Object.entries(history.changes));
const bindings = new Map(Object.entries(history.bindings));

function inside(base, cwd) {
	const path = relative(base, cwd);
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

const members = new Map();
let reviewIndex;

function visible(info) {
	const cwd = info.cwdKey;
	if (!isAbsolute(cwd) || resolve(cwd) !== cwd) return false;
	// Rust sends the most specific checkout first, including excluded roots.
	const tree = trees.find((entry) => inside(entry.path, cwd));
	const bound = bindingsById.get(info.id);
	// An unambiguous badge never substitutes for the workspace ownership checks below.
	const badge = tree === undefined && bound && badgeIds.has(info.id);
	if (bound !== undefined && bound !== tree && !badge) return false;
	if (tree?.reviewRefs) {
		if (info.cwd !== cwd || (tree.since !== undefined && !(info.created.getTime() >= tree.since))) return false;
		const matches = (ref, log) => ref.sessionId === log.sessionId &&
			ref.sessionGeneration === log.sessionGeneration && ref.storeId === info.ref.storeId;
		if (tree.path === cwd && tree.reviewRefs.some((ref) => ref.placement && matches(ref, info.ref))) return true;
		// The embedded read-only index shares one snapshot across the page.
		reviewIndex ??= openSessionIndex(join(directory, SESSION_STORE_DATABASE_FILENAME));
		const member = reviewIndex.lookup(info.id, "")?.member;
		if (member?.kind === "ordinary") {
			if (!ordinaryLog(member, info, tree.reviewRefs)) return false;
		} else if (tree.path !== cwd || !member || !matches(member, info.ref) || !tree.reviewRefs.some((ref) =>
			ref.placement && matches(ref, member.source) && sameRecord(ref.placement, member.placement))) return false;
		members.set(info.id, member);
		return true;
	}
	if (tree) return tree.id !== undefined && (tree.since === undefined || info.created.getTime() >= tree.since);
	return inside(root, cwd) && !excludeRoots.some((path) => inside(path, cwd)) && !managedRoots.some((path) => inside(path, cwd));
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
			const stored = (await listSessionLocations(directory, roots)).filter(visible);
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
					firstMessage: title(info.firstMessage),
					sessionName: info.name === undefined ? undefined : title(info.name),
				});
			}
			rows.push({ reference: info.ref, member: members.get(info.id), cwdKey: info.cwdKey, createdAt: info.created.getTime() || 0, item: sanitizer.sanitizeValue(item) });
		}
		return { rows, hasMore };
	} finally {
		reviewIndex?.close();
		await lease.release();
	}
}

process.stdout.write(JSON.stringify(await read()));
