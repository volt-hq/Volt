import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import {
	allocateIrohRemoteWorkspaceGeneration,
	readIrohRemoteHostState,
	writeIrohRemoteHostState,
} from "../src/core/remote/iroh/state.ts";
import {
	IROH_REMOTE_REVIEW_FINDINGS_CHATS_MAX,
	IrohRemoteHostStateManager,
} from "../src/core/remote/iroh/state-manager.ts";
import type { ReviewFindingsChats } from "../src/daemon/review-findings-chats.ts";
import { authorizationIn, createFindingsChatKeeper, PHONE_NODE_ID } from "./utilities/findings-chat-keeper.ts";
import { createIrohRemoteHostStateFixture } from "./utilities/iroh-host-state.ts";

const RUN = { runId: "review:1317", sourceSessionId: "source", sourceSessionGeneration: "source-gen" };

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function keeper(workspaces: Record<string, string> = { volt: "/workspace/volt" }) {
	const directory = mkdtempSync(join(tmpdir(), "volt-findings-chats-"));
	directories.push(directory);
	const statePath = join(directory, "state.json");
	return { statePath, keeper: await createFindingsChatKeeper(statePath, workspaces) };
}

function reserved(result: Awaited<ReturnType<ReviewFindingsChats["open"]>>) {
	if (!result.ok || result.value.state !== "reserved")
		throw new Error(`Expected a reservation: ${JSON.stringify(result)}`);
	return result.value;
}

describe("the daemon's findings chats", () => {
	it("reserves a chat durably before answering, serializes its opens, and links it on commit", async () => {
		const { statePath, keeper: chats } = await keeper();
		const authorization = await chats.authorization();
		const first = reserved(await chats.chats.open("worker-1", authorization, RUN));
		// Durable before it was answered.
		const stored = await readIrohRemoteHostState(statePath);
		expect(stored.clients[0]?.reviewFindingsChats).toEqual([
			{
				workspace: "volt",
				workspaceGeneration: authorization.workspaceGeneration,
				...RUN,
				sessionId: first.sessionId,
				createdAt: expect.any(Number),
			},
		]);
		// Another open waits while the lease is held, from any worker.
		expect(await chats.chats.open("worker-1", authorization, RUN)).toEqual({ ok: false, code: "busy" });
		expect(await chats.chats.open("worker-2", authorization, RUN)).toEqual({ ok: false, code: "busy" });

		expect(await chats.chats.commit("worker-2", first.leaseId, "chat-gen")).toEqual({ ok: false, code: "not_found" });
		expect(await chats.chats.commit("worker-1", first.leaseId, "chat-gen")).toEqual({ ok: true, value: undefined });
		const linked = {
			ok: true,
			value: { state: "linked", sessionId: first.sessionId, sessionGeneration: "chat-gen" },
		};
		expect(await chats.chats.open("worker-2", authorization, RUN)).toEqual(linked);
		// A restarted daemon answers the same link.
		chats.restart();
		expect(await chats.chats.open("worker-3", await chats.authorization(), RUN)).toEqual(linked);
	});

	it("keeps a reservation past its lease: a release, the worker's connection, or a restart hands it to the next open", async () => {
		const { keeper: chats } = await keeper();
		const authorization = await chats.authorization();
		const first = reserved(await chats.chats.open("worker-1", authorization, RUN));
		expect(chats.chats.release("worker-2", first.leaseId)).toEqual({ ok: false, code: "not_found" });
		expect(chats.chats.release("worker-1", first.leaseId)).toEqual({ ok: true, value: undefined });

		const second = reserved(await chats.chats.open("worker-2", authorization, RUN));
		expect(second.sessionId).toBe(first.sessionId);
		chats.chats.releaseOwner("worker-2");
		// A lease that ended cannot commit.
		expect(await chats.chats.commit("worker-2", second.leaseId, "late")).toEqual({ ok: false, code: "not_found" });

		const third = reserved(await chats.chats.open("worker-3", authorization, RUN));
		chats.restart();
		const fourth = reserved(await chats.chats.open("worker-4", await chats.authorization(), RUN));
		expect([third.sessionId, fourth.sessionId]).toEqual([first.sessionId, first.sessionId]);
	});

	it("keys a chat by run, canonical source, workspace registration, and pairing", async () => {
		const { statePath, keeper: chats } = await keeper({ volt: "/workspace/volt", docs: "/workspace/docs" });
		const volt = await chats.authorization(PHONE_NODE_ID, "volt");
		const open = async (authorization: typeof volt, run = RUN) => {
			const opened = reserved(await chats.chats.open("worker-1", authorization, run));
			chats.chats.release("worker-1", opened.leaseId);
			return opened.sessionId;
		};
		const chat = await open(volt);
		const others = [
			await open(volt, { ...RUN, runId: "review:other" }),
			await open(volt, { ...RUN, sourceSessionGeneration: "recreated" }),
			await open(await chats.authorization(PHONE_NODE_ID, "docs")),
		];
		expect(new Set([chat, ...others]).size).toBe(4);
		expect(await open(volt)).toBe(chat);

		// Registered again, the workspace is another: its earlier chats are forgotten at the next write.
		const reregistered = await readIrohRemoteHostState(statePath);
		allocateIrohRemoteWorkspaceGeneration(reregistered, "volt");
		await writeIrohRemoteHostState(statePath, reregistered);
		chats.restart();
		expect(await chats.chats.open("worker-1", volt, RUN)).toEqual({ ok: false, code: "revoked" });
		const current = await chats.authorization(PHONE_NODE_ID, "volt");
		const afterRegistration = await open(current);
		expect(afterRegistration).not.toBe(chat);
		const kept = (await readIrohRemoteHostState(statePath)).clients[0]?.reviewFindingsChats ?? [];
		expect(kept.map((entry) => entry.workspace)).toEqual(["docs", "volt"]);

		// A revoked device opens nothing; paired again, it starts over.
		await chats.manager.revokeClient(PHONE_NODE_ID);
		expect(await chats.chats.open("worker-1", current, RUN)).toEqual({ ok: false, code: "revoked" });
		const revoked = await chats.manager.getState();
		expect(revoked.revokedClients[0]).not.toHaveProperty("reviewFindingsChats");
		const repaired = createIrohRemoteHostStateFixture({
			...revoked,
			revokedClients: [],
			clients: [
				{
					nodeId: PHONE_NODE_ID,
					label: "Phone",
					allowedWorkspaces: ["volt", "docs"],
					rpcGrant: { ...createIrohRemotePresetAccess("coding").rpcGrant, revision: 2 },
					pairedAt: 2,
					lastSeenAt: 2,
				},
			],
		});
		await writeIrohRemoteHostState(statePath, repaired);
		chats.restart();
		expect(await chats.chats.open("worker-1", current, RUN)).toEqual({ ok: false, code: "revoked" });
		expect(await open(authorizationIn(repaired, PHONE_NODE_ID, "volt"))).not.toBe(afterRegistration);
	});

	it("links only the conversation it reserved, and the same link again", async () => {
		const { keeper: chats } = await keeper();
		const authorization = await chats.authorization();
		const chat = reserved(await chats.chats.open("worker-1", authorization, RUN));
		const manager = chats.manager;
		await expect(manager.linkReviewFindingsChat(authorization, RUN, "another", "gen")).resolves.toBe(false);
		await expect(manager.linkReviewFindingsChat(authorization, RUN, chat.sessionId, "gen")).resolves.toBe(true);
		await expect(manager.linkReviewFindingsChat(authorization, RUN, chat.sessionId, "gen")).resolves.toBe(true);
		await expect(manager.linkReviewFindingsChat(authorization, RUN, chat.sessionId, "other-gen")).resolves.toBe(
			false,
		);
	});

	it("forgets a device's oldest chats past its bound", async () => {
		const state = createIrohRemoteHostStateFixture({
			workspaces: [{ name: "volt", path: "/workspace/volt" }],
			clients: [
				{
					nodeId: PHONE_NODE_ID,
					label: "Phone",
					allowedWorkspaces: ["volt"],
					rpcGrant: createIrohRemotePresetAccess("coding").rpcGrant,
					pairedAt: 1,
					lastSeenAt: 1,
				},
			],
		});
		const manager = new IrohRemoteHostStateManager({ initialState: state });
		const authorization = authorizationIn(state, PHONE_NODE_ID, "volt");
		for (let index = 0; index <= IROH_REMOTE_REVIEW_FINDINGS_CHATS_MAX; index++) {
			const opened = await manager.openReviewFindingsChat(
				authorization,
				{ ...RUN, runId: `run-${index}` },
				`s-${index}`,
			);
			expect(opened.ok).toBe(true);
		}
		const chats = (await manager.getState()).clients[0]?.reviewFindingsChats ?? [];
		expect(chats).toHaveLength(IROH_REMOTE_REVIEW_FINDINGS_CHATS_MAX);
		expect(chats[0]?.runId).toBe("run-1");
		expect(chats.at(-1)?.runId).toBe(`run-${IROH_REMOTE_REVIEW_FINDINGS_CHATS_MAX}`);
	});
});
