// #1814: the real reconnecting terminal stays alive while the Rust fixture restarts voltd.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectThrough } from "../../coding-agent/src/client/conversation-connector.ts";
import { VERSION } from "../../coding-agent/src/config.ts";
import { createDaemonClient } from "../../coding-agent/src/daemon/control-client.ts";
import { probeDaemon } from "../../coding-agent/src/daemon/spawn.ts";
import { DaemonConnector } from "../../coding-agent/src/modes/interactive/daemon-connector.ts";

const agentDir = process.env.VOLT_CODING_AGENT_DIR;
const cwd = join(agentDir, "..", "workspace");
const env = Object.fromEntries(
	["SystemRoot", "PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "VOLT_SYSTEM_TEMP_DIR"].flatMap((k) =>
		process.env[k] ? [[k, process.env[k]]] : [],
	),
);
const config = {
	trust: false,
	extensions: [resolve("tests/held-load.mjs")],
	noExtensions: true,
	noSkills: true,
	noContextFiles: true,
};
const connector = new DaemonConnector({
	agentDir,
	startup: { target: { kind: "new" }, cwd },
	spawn: { env, cwd, config, persist: true, session: {} },
	daemon: {
		ensure: async () => ({ ...(await probeDaemon(agentDir)), spawned: false }),
		probe: probeDaemon,
		waitForExit: async () => "exited",
		isServiceProcess: async () => false,
	},
});
async function control() {
	const { socketPath, authToken } = await probeDaemon(agentDir);
	return createDaemonClient({ socketPath, authToken, client: "cli", version: VERSION, reconnect: false });
}
const resumed = Promise.withResolvers();
const failed = Promise.withResolvers();
let phase = "startup";
setTimeout(() => {
	console.error(`deadline at ${phase}`);
	process.exit(1);
}, 60000).unref();
const client = await connectThrough(connector, {
	onMoveFailed: (error, target) => failed.resolve([error.message, target]),
	onReconnected: () => resumed.resolve(),
	onStopped: () => {
		throw new Error("terminal stopped");
	},
});
const source = client.conversation;
await client.intent("set_session_name", { name: "source", sessionId: source });
writeFileSync(join(agentDir, "hold"), "");
const cli = await control();
phase = "opening";
const target = (await client.intent("new_session", {})).conversation;
assert.ok(target && target !== source);
while (!existsSync(join(agentDir, "waiting"))) {
	if (await Promise.race([failed.promise, delay(50, false)])) assert.fail(JSON.stringify(await failed.promise));
}
const status = await cli.request({ type: "status" });
assert.deepEqual(
	status.workers.map((w) => w.sessionIds),
	[[source, target]],
);
phase = "shutdown";
assert.equal((await cli.request({ type: "shutdown" })).type, "ok");
assert.deepEqual(await failed.promise, ["The daemon is shutting down", target]);
await cli.close();
phase = "reconnecting";
await resumed.promise;
assert.equal(client.moving, undefined);
assert.equal(client.conversation, source);
assert.equal((await client.query("conversation_info")).id, source);
await client.stop();
await connector.dispose();
const next = await control();
assert.equal((await next.request({ type: "shutdown" })).type, "ok");
await next.close();
