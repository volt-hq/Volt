import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { ExtensionPermissionStore, extensionFingerprint } from "../../src/core/extensions/permissions.ts";
import { manifest } from "./faux-provider-extension.ts";

/** A standalone faux provider shared by the two CLIs. Never pass through provider credentials. */
export function developmentCliEnv(root: string, agentDir: string, sessionDir?: string): NodeJS.ProcessEnv {
	const path = realpathSync.native(fileURLToPath(new URL("./faux-provider-extension.ts", import.meta.url)));
	new ExtensionPermissionStore(agentDir).acknowledge({
		id: manifest.id,
		fingerprint: extensionFingerprint({ id: manifest.id, path }),
		permissions: [...manifest.permissions],
		version: "local",
	});
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", extensionPaths: [path], sessionDir }),
	);
	return {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		ComSpec: process.env.ComSpec,
		PATHEXT: process.env.PATHEXT,
		HOME: root,
		USERPROFILE: root,
		APPDATA: root,
		LOCALAPPDATA: root,
		TEMP: root,
		TMP: root,
		[ENV_AGENT_DIR]: agentDir,
		VOLT_OFFLINE: "1",
		VOLT_SKIP_VERSION_CHECK: "1",
		VOLT_DISABLE_LAN_DISCOVERY: "1",
		VOLT_IROH_RELAY_MODE: "disabled",
		VOLT_DAEMON_INHERIT_ENV: "1",
	};
}
