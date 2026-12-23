/**
 * The daemon's side of paired devices' findings chats, for tests: a state
 * file holding paired devices and registered workspaces, the daemon's
 * `ReviewFindingsChats` over it, and the findings chat service a worker gives
 * a relayed phone (`serve-phone.ts`), with the daemon's refusals as a worker
 * maps them. `restart` reads the file anew, as a restarted daemon does: every
 * lease is gone, and every durable reservation and link stays.
 */

import type { ReviewFindingsChatService } from "../../src/core/host/review-handoff.ts";
import { IntentRejectedError } from "../../src/core/protocol/intents/types.ts";
import { createIrohRemotePresetAccess } from "../../src/core/remote/iroh/access-grant.ts";
import type { IrohRemoteClientAuthorizationSuccess } from "../../src/core/remote/iroh/authorization.ts";
import { type IrohRemoteHostState, writeIrohRemoteHostState } from "../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../src/core/remote/iroh/state-manager.ts";
import { ReviewFindingsChats } from "../../src/daemon/review-findings-chats.ts";
import { createIrohRemoteHostStateFixture } from "./iroh-host-state.ts";

export const PHONE_NODE_ID = "phone-node";

export interface FindingsChatKeeper {
	manager: IrohRemoteHostStateManager;
	chats: ReviewFindingsChats;
	/** The device's current authorization in `workspace` (the first registered by default). */
	authorization(nodeId?: string, workspace?: string): Promise<IrohRemoteClientAuthorizationSuccess>;
	/** The findings chat service a worker connection `owner` gives a phone relayed with `authorization`. */
	service(authorization: IrohRemoteClientAuthorizationSuccess, owner?: string): ReviewFindingsChatService;
	/** Read the state file anew, as a restarted daemon does. */
	restart(): void;
}

/**
 * A keeper over the state file `statePath`, written with one paired device allowed in `workspaces`
 * (name to path), each registered.
 */
export async function createFindingsChatKeeper(
	statePath: string,
	workspaces: Readonly<Record<string, string>>,
): Promise<FindingsChatKeeper> {
	const names = Object.keys(workspaces);
	await writeIrohRemoteHostState(
		statePath,
		createIrohRemoteHostStateFixture({
			workspaces: names.map((name) => ({ name, path: workspaces[name]! })),
			clients: [
				{
					nodeId: PHONE_NODE_ID,
					label: "Phone",
					allowedWorkspaces: [...names],
					rpcGrant: createIrohRemotePresetAccess("coding").rpcGrant,
					pairedAt: 1,
					lastSeenAt: 1,
				},
			],
		}),
	);
	const keeper: FindingsChatKeeper = {
		manager: new IrohRemoteHostStateManager({ statePath }),
		chats: undefined as unknown as ReviewFindingsChats,
		async authorization(nodeId = PHONE_NODE_ID, workspace = names[0]!) {
			return authorizationIn(await keeper.manager.getState(), nodeId, workspace);
		},
		service(authorization, owner = "worker-1") {
			return {
				async open(run, replaces) {
					const opened = await keeper.chats.open(
						owner,
						authorization,
						{
							runId: run.runId,
							sourceSessionId: run.source.sessionId,
							sourceSessionGeneration: run.source.sessionGeneration,
						},
						replaces,
					);
					if (!opened.ok) {
						if (opened.code === "busy") return { state: "busy" };
						throw opened.code === "revoked"
							? new IntentRejectedError("not_allowed", "The device's access changed; reconnect")
							: new IntentRejectedError("unavailable", "The host cannot keep this device's findings chat now");
					}
					const chat = opened.value;
					if (chat.state === "linked") {
						return {
							state: "linked",
							chat: { sessionId: chat.sessionId, sessionGeneration: chat.sessionGeneration },
						};
					}
					const chats = keeper.chats;
					return {
						state: "reserved",
						sessionId: chat.sessionId,
						async commit(sessionGeneration) {
							const committed = await chats.commit(owner, chat.leaseId, sessionGeneration);
							if (!committed.ok) throw new Error(`commit refused: ${committed.code}`);
						},
						async release() {
							chats.release(owner, chat.leaseId);
						},
					};
				},
			};
		},
		restart() {
			keeper.manager = new IrohRemoteHostStateManager({ statePath });
			keeper.chats = new ReviewFindingsChats(keeper.manager);
		},
	};
	keeper.chats = new ReviewFindingsChats(keeper.manager);
	return keeper;
}

/** The authorization `nodeId` holds in `workspace` under `state`, as the daemon's handshake gives it. */
export function authorizationIn(
	state: IrohRemoteHostState,
	nodeId: string,
	workspace: string,
): IrohRemoteClientAuthorizationSuccess {
	const client = state.clients.find((entry) => entry.nodeId === nodeId);
	const registered = state.workspaces.find((entry) => entry.name === workspace);
	if (!client || !registered) throw new Error(`No client ${nodeId} in workspace ${workspace}`);
	return {
		ok: true,
		allowTools: "",
		client: structuredClone(client),
		paired: false,
		pairingSecretConsumed: false,
		workspace: { ...registered },
		workspaceGeneration: state.workspaceGenerations.find((record) => record.workspaceName === workspace)!.generation,
		workspaceNames: [workspace],
		workspaces: [{ name: workspace, status: "available" }],
	};
}
