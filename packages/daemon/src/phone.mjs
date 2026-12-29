// The source worker owns SQLite, including creation, writer locks and store
// generations. Return only the log identity and placement, never its contents.
import { resolveIrohRemoteWorkspaceProjectTrusted } from "./src/core/remote/iroh/host-policy.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "./src/core/session-manager.ts";
import { ProjectTrustStore } from "./src/core/trust-manager.ts";

process.execArgv = ["--conditions=volt-source"];
const [, root, resourcesRoot, cwd, target, requested] = process.argv;
const agent = process.env.VOLT_CODING_AGENT_DIR;
const directory = getDefaultSessionDir(agent);
const projectTrusted = resolveIrohRemoteWorkspaceProjectTrusted(
	{ path: root },
	{ resourcesRoot, trustStore: new ProjectTrustStore(agent) },
);
const stored = requested && (await findSessionLocation(directory, requested));
let result;
if (stored) {
	result = { reference: stored.ref, cwd: stored.cwd, cwdKey: stored.cwdKey, createdAt: stored.created.getTime(), selection: "resumed" };
} else if (target !== "session") {
	const manager = await SessionManager.create(cwd, directory, target === "new" ? { id: requested } : undefined);
	try {
		result = {
			reference: manager.getSessionRef(), cwd, cwdKey: cwd, createdAt: Date.parse(manager.getHeader().timestamp),
			selection: target === "last" && requested ? "created_after_missing" : "created",
		};
	} finally {
		await manager.closePersistence();
	}
}
process.stdout.write(JSON.stringify({ ...result, projectTrusted }));
