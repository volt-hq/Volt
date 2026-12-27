// #395: a concurrent starter distinguishes a proven refusal from a stale
// pidfile or a listening endpoint that never confirms it is serving.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	createDaemonProof,
	createHelloChallenge,
	helloProofMatches,
	PROTOCOL_VERSION,
} from "../../coding-agent/src/daemon/control-protocol.ts";

const [, , agent, executable] = process.argv;
const dir = join(agent, "daemon");
const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\voltd-${randomUUID()}` : join(dir, "voltd.sock");
const token = randomUUID();
const owner = { pid: process.pid, startedAtMs: Date.now(), token: randomUUID() };
mkdirSync(join(dir, "voltd.lock"));
writeFileSync(join(dir, "voltd.lock/owner.json"), JSON.stringify(owner));
writeFileSync(join(dir, "voltd.pid"), JSON.stringify({ ...owner, token, socketPath, version: "test" }));

for (const [scenario, code] of [
	["mismatch", 5],
	["unproven", 6],
	["silent", 6],
	["status", 3],
]) {
	const server = createServer(async (socket) => {
		const lines = createInterface({ input: socket });
		const challenge = createHelloChallenge();
		const binding = { challenge, socketPath };
		socket.write(`${JSON.stringify({ type: "hello_challenge", nonce: challenge })}\n`);
		for await (const line of lines) {
			const message = JSON.parse(line);
			if (message.type === "hello") {
				assert.equal(message.protocolVersion, PROTOCOL_VERSION);
				assert.equal(message.client, "cli");
				assert.ok(helloProofMatches("control", token, binding, message.controlProof));
				const daemonProof = createDaemonProof("control", token, binding, message.controlProof);
				const ack = {
					type: "hello_ack",
					ok: true,
					version: "test",
					protocolVersion: PROTOCOL_VERSION,
					daemonProof,
				};
				if (scenario === "mismatch" || scenario === "unproven") {
					ack.ok = false;
					ack.protocolVersion++;
					ack.error = "protocol_mismatch";
					if (scenario === "unproven") delete ack.daemonProof;
				}
				socket.write(`${JSON.stringify(ack)}\n`);
			} else if (scenario === "status") {
				assert.equal(message.type, "status");
				socket.write(`${JSON.stringify({ type: "status_result", id: message.id, pid: process.pid })}\n`);
			}
		}
	});
	server.listen(socketPath);
	await once(server, "listening");
	const child = spawn(executable, ["--agent-dir", agent], { timeout: 5000, stdio: "inherit" });
	const [actual] = await once(child, "exit");
	server.close();
	await once(server, "close");
	assert.equal(actual, code, scenario);
}
