/**
 * Regression #1398: a device paired with the default access, `coding`, was refused when it created a worktree
 * (a new agent in its own worktree, or the checkout of a pull request review), and learned so only by trying.
 * Its agents run commands, so the device could already have one created or removed.
 */

import {
	REMOTE_ACCESS_PRESET_CAPABILITIES,
	type RemoteAccessPresetName,
	type RemoteGrant,
} from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { createIrohRemotePresetAccess } from "../../../src/core/remote/iroh/access-grant.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";

/** Everything that creates, removes or checks out into a daemon-managed worktree. */
const WORKTREE_INTENTS = ["create_worktree", "remove_worktree", "prepare_pr_review"] as const;

describe("#1398 coding access manages worktrees", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function phone(
		harness: HostHarness,
		conversation: HostedConversation,
		grant: RemoteGrant,
	): Promise<RemotePhone> {
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant,
			redaction: { workspacePath: conversation.cwd },
			redirect: {},
		});
		const device = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close().catch(() => undefined);
			await device.close();
		});
		await device.hello();
		await device.subscribe(conversation.id);
		return device;
	}

	/** Why the host refused an intent sent with input its schema rejects: the grant is checked before the input. */
	async function refusal(device: RemotePhone, intent: string): Promise<unknown> {
		const outcome = await device.intent(intent, { unexpectedField: true });
		return outcome.type === "rejected" ? outcome.reason : undefined;
	}

	it("is granted with coding and full access, and not with review or chat", () => {
		const grants = (access: RemoteAccessPresetName) =>
			REMOTE_ACCESS_PRESET_CAPABILITIES[access].includes("worktrees.manage.v1");
		expect({
			coding: grants("coding"),
			full: grants("full"),
			review: grants("review"),
			chat: grants("chat"),
		}).toEqual({ coding: true, full: true, review: false, chat: false });
		// What pairing stores for a device is the preset's.
		expect(createIrohRemotePresetAccess("coding").rpcGrant.capabilities).toContain("worktrees.manage.v1");
	});

	it("admits a coding device's worktree intents, and names the capability a review or chat device lacks", async () => {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();

		const coding = await phone(harness, conversation, createIrohRemotePresetAccess("coding").rpcGrant);
		for (const intent of WORKTREE_INTENTS) {
			// Past the grant: only the input is refused.
			expect(await refusal(coding, intent), intent).toMatchObject({ code: "invalid_input" });
		}

		for (const access of ["review", "chat"] as const) {
			const device = await phone(harness, conversation, createIrohRemotePresetAccess(access).rpcGrant);
			for (const intent of WORKTREE_INTENTS) {
				expect(await refusal(device, intent), `${intent} with ${access} access`).toMatchObject({
					code: "not_allowed",
					requiredCapability: "worktrees.manage.v1",
				});
			}
		}
	});
});
