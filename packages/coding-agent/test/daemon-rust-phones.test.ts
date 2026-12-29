import { randomUUID } from "node:crypto";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { connectHeadlessTui, createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)(
	"Rust Iroh conversation routing",
	() => {
		it("continues the phone's stored conversation in the same worker from a TUI", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			harness.faux.setResponses([
				fauxAssistantMessage("reply for phone"),
				fauxAssistantMessage("reply for terminal"),
			]);
			const sessionId = randomUUID();
			const opened = await paired.openConversation({ target: "new", sessionId });
			expect(opened.handshake).toMatchObject({
				success: true,
				clientNodeId: paired.nodeId,
				sessionId,
				conversation: { selection: "created", sessionId },
			});
			const saved = await findSessionLocation(getDefaultSessionDir(harness.agentDir), sessionId);
			expect(saved?.cwd).toBe(harness.workspacePath);
			const phone = opened.phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			expect(await phone.intent("prompt", { message: "from my phone" })).toMatchObject({ type: "accepted" });
			await expect.poll(() => JSON.stringify(phone.frames)).toContain("reply for phone");
			const [worker] = (await harness.status()).workers;
			expect(worker).toMatchObject({ origin: "phone", sessionIds: [sessionId], clients: { remote: 1, local: 0 } });
			await opened.close();
			await expect.poll(async () => (await harness.status()).workers[0]?.clients.remote).toBe(0);

			const tui = await connectHeadlessTui(harness);
			const { opened: resumed, transport } = await openDaemonConversation(tui, {
				clientKey: "terminal",
				target: { kind: "session", sessionId },
				spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
			});
			expect(resumed).toMatchObject({ sessionId, selection: "resumed", spawned: false });
			const client = new ProtocolClient({ followMoves: "reconnect" });
			onTestFinished(() => client.stop());
			await client.connect(transport);
			expect(JSON.stringify(client.state.entries)).toContain("from my phone");
			expect(JSON.stringify(client.state.entries)).toContain("reply for phone");
			await client.promptAndWait("continue from my terminal");
			expect(JSON.stringify(client.state.entries)).toContain("reply for terminal");
			// Pipeline the protocol hello: bytes after the first newline belong to the worker.
			const last = await paired.openConversation({ target: "last" }, undefined, {
				type: "hello",
				protocol: 1,
				client: { name: "phone", version: "1" },
				accepts: { hostRequests: [] },
			});
			expect(last.handshake).toMatchObject({ success: true, sessionId, conversation: { selection: "resumed" } });
			await expect.poll(() => last.phone!.frames[0]?.type).toBe("welcome");
			await last.phone!.subscribe(sessionId);
			expect(JSON.stringify(last.phone!.frames)).toContain("reply for terminal");
			expect((await harness.status()).workers).toMatchObject([
				{ workerId: worker!.workerId, clients: { remote: 1, local: 1 } },
			]);

			// Verify the original writer committed both turns, not just the live projection.
			await client.stop();
			await last.close();
			expect(await harness.shutdown()).toBe(0);
			const log = await SessionManager.open(saved!.ref);
			try {
				const transcript = JSON.stringify(log.getEntries());
				expect(transcript).toContain("reply for phone");
				expect(transcript).toContain("reply for terminal");
			} finally {
				await log.closePersistence();
			}
		}, 60_000);

		it("attaches a phone to a TUI log and ends the relay on an access change", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => paired.close());
			const tui = await connectHeadlessTui(harness);
			const { opened, transport } = await openDaemonConversation(tui, {
				clientKey: "terminal",
				target: { kind: "new" },
				spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
			});
			const client = new ProtocolClient({ followMoves: "reconnect" });
			onTestFinished(() => client.stop());
			await client.connect(transport);
			const stream = await paired.openConversation({ target: "session", sessionId: opened.sessionId });
			expect(stream.handshake).toMatchObject({ success: true, sessionId: opened.sessionId });
			await stream.phone!.hello();
			await stream.phone!.subscribe(opened.sessionId);
			expect((await harness.status()).workers).toMatchObject([{ origin: "tui", clients: { remote: 1, local: 1 } }]);
			expect(
				await harness.control.request({
					type: "client_access_update",
					clientNodeId: paired.nodeId,
					expectedRevision: 1,
					allowedTools: [],
					rpcCapabilities: [],
				}),
			).toMatchObject({ type: "client_access_updated" });
			await stream.phone!.ended;
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
			expect(
				(await paired.openConversation({ target: "session", sessionId: opened.sessionId })).handshake,
			).toMatchObject({
				success: false,
				error: "rpc_capability_denied: conversation.observe.v1",
			});
		}, 60_000);

		it("checks the selected log, attaching grant and detached opener's authority", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const owner = await pairPhone(harness);
			onTestFinished(() => owner.close());
			const limited = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => limited.close());
			const store = getDefaultSessionDir(harness.agentDir);
			const missing = randomUUID();
			expect((await owner.openConversation({ target: "session", sessionId: missing })).handshake).toMatchObject({
				success: false,
				outcome: "session_unavailable",
			});
			expect(await findSessionLocation(store, missing)).toBeUndefined();
			const other = await SessionManager.create(harness.agentDir, store);
			const outside = other.getSessionId();
			await other.closePersistence();
			expect((await owner.openConversation({ target: "session", sessionId: outside })).handshake).toMatchObject({
				success: false,
				outcome: "session_unavailable",
			});
			expect((await harness.status()).workers).toHaveLength(0);
			const { sessionId } = await harness.createSession();
			const stream = await owner.openConversation({ target: "session", sessionId });
			expect(stream.handshake).toMatchObject({ success: true, sessionId });
			expect((await limited.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
				success: false,
				outcome: "conversation_in_use",
				sessionId,
			});
			await stream.close();
			await expect.poll(async () => (await harness.status()).workers[0]?.clients.remote).toBe(0);
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: owner.nodeId })).toMatchObject({
				type: "ok",
			});
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
			expect((await owner.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
				success: false,
				outcome: "client_revoked",
			});
		}, 60_000);
	},
);
