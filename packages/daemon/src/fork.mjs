// Reuse Volt's single session writer: it owns locking, branch projection,
// lineage and the policy for source-linked review discussions.
import { SessionManager } from "./src/core/session-manager.ts";

// File-based store worker threads cannot inherit --eval or --input-type.
process.execArgv = ["--conditions=volt-source"];
const [, source, cwd, directory, id] = process.argv;
const manager = await SessionManager.forkFrom(JSON.parse(source), cwd, directory, { id });
let reference;
try {
	reference = manager.getSessionRef();
} finally {
	await manager.closePersistence();
}
process.stdout.write(JSON.stringify(reference));
