// Reuse the source installation's directory, device-log and auth-file policies.
// Only the daemon supplies a root. Neither key material nor logs travel in argv.
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage } from "./src/core/auth-storage.ts";
import {
	parseIrohRemoteDeviceLogUploadCommand,
	uploadIrohRemoteDeviceLog,
} from "./src/core/remote/iroh/device-log-rpc.ts";
import { BRAVE_SEARCH_AUTH_PROVIDER } from "./src/core/tools/web-search-auth.ts";
import { listWorkspaceDirectories } from "./src/daemon/workspace-directory.ts";

const { operation, workspacePath, input } = JSON.parse(readFileSync(0, "utf8"));
if (realpathSync.native(workspacePath) !== workspacePath) throw new Error("Workspace changed");
async function run() {
	switch (operation) {
		case "workspace_directories": {
			const result = await listWorkspaceDirectories(workspacePath, input.path);
			return result.ok ? { path: result.currentPath, directories: result.directories } : { error: result.error };
		}
		case "upload_device_logs":
			try {
				return await uploadIrohRemoteDeviceLog(input, { workspacePath });
			} catch {
				// Only the parser's public diagnostics can cross the boundary. A write
				// exception can include the host path or the device's input.
				const parsed = parseIrohRemoteDeviceLogUploadCommand(input, { workspacePath });
				return { error: parsed.ok ? "device_log_write_failed" : parsed.error };
			}
		case "web_search_status":
		case "set_web_search_key": {
			const auth = AuthStorage.create(join(process.env.VOLT_CODING_AGENT_DIR, "auth.json"));
			if (operation === "set_web_search_key") {
				const key = input.apiKey?.trim();
				if (key) auth.set(BRAVE_SEARCH_AUTH_PROVIDER, { type: "api_key", key });
				else auth.remove(BRAVE_SEARCH_AUTH_PROVIDER);
				auth.reload();
			}
			if (auth.drainErrors().length) throw new Error("Auth storage unavailable");
			const entry = auth.get(BRAVE_SEARCH_AUTH_PROVIDER);
			const configured = entry?.type === "api_key" && entry.key.trim().length > 0;
			return operation === "web_search_status" ? { webSearch: { configured } } : { configured };
		}
		default:
			throw new Error("Unknown host operation");
	}
}
process.stdout.write(JSON.stringify(await run()));
