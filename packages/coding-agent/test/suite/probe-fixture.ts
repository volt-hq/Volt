import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { expect, onTestFinished, vi } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/index.ts";
import { localProfile, remoteProfile } from "../../src/core/protocol/profiles.ts";
import { type ServeConnectionOptions, serveHostConnection } from "../../src/core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../../src/core/protocol/transport/index.ts";
import { type FaultyConversationLog, injectFaultyLog } from "../utilities/faulty-log.ts";
import { PROBE_SUBJECT_BASE, PROBE_SUBJECT_HEAD, PROBE_SUBJECT_PATH, probeHost } from "../utilities/probe-host.ts";
import { createHostHarness } from "./host-harness.ts";

export const standard = { target: "uncommitted", scope: "value.ts", engineParams: { streamlined: true } } as const;

/** Real host, writer and protocol admission, with no confirmation UI or real provider. */
export async function probeFixture(
	profile: "local" | "remote" | "observe" = "local",
	{
		extension,
		swift,
		...access
	}: Pick<ServeConnectionOptions, "authority" | "revalidate"> & {
		extension?: ExtensionFactory;
		/** Also change the approved Swift subject of the native recipe. */
		swift?: boolean;
	} = {},
) {
	let log: FaultyConversationLog | undefined;
	const harness = await createHostHarness({
		whenUnattached: "keep",
		...(extension ? { extension, permissions: ["exec" as const] } : {}),
		beforeCreate: (manager) => {
			log ??= injectFaultyLog(manager);
		},
	});
	onTestFinished(() => harness.cleanup());
	const source = await harness.openStartup();
	if (!log) throw new Error("No source log");
	const root = realpathSync.native(source.cwd);
	const git = (...args: string[]) => {
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	};
	git("init", "--initial-branch=main");
	const file = join(root, "value.ts");
	writeFileSync(file, "export const value = 1;\n");
	const subject = join(root, PROBE_SUBJECT_PATH);
	if (swift) {
		mkdirSync(dirname(subject), { recursive: true });
		writeFileSync(subject, PROBE_SUBJECT_BASE);
	}
	git("add", "value.ts", ...(swift ? [PROBE_SUBJECT_PATH] : []));
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
	writeFileSync(file, "export const value = 2;\n");
	if (swift) writeFileSync(subject, PROBE_SUBJECT_HEAD);
	source.session.settingsManager.setProjectTrusted(true);
	const policy = probeHost(root);
	policy.project.allowRemote = true;
	const pair = createLoopbackRpcTransportPair();
	const subscriber =
		profile === "local"
			? localProfile
			: remoteProfile({
					grant: {
						schemaVersion: 1,
						revision: 1,
						capabilities:
							profile === "observe"
								? ["conversation.observe.v1"]
								: ["conversation.observe.v1", "conversation.control.v1"],
					},
					bound: source.id,
					redaction: { workspacePath: root },
				});
	const connection = serveHostConnection(
		pair.server,
		subscriber,
		{ host: harness.host, conversation: source, anchor: false, ...access },
		policy.host,
	);
	onTestFinished(() => connection.close());
	const frames: HostFrame[] = [];
	pair.client.onValue?.((frame) => {
		frames.push(frame as HostFrame);
	});
	await pair.client.write({
		type: "hello",
		protocol: 1,
		client: { name: "test", version: "1" },
		accepts: { hostRequests: [] },
	});
	await connection.ready;
	await pair.client.write({ type: "subscribe", subscriptionId: "source", conversation: source.id, after: "snapshot" });
	await vi.waitFor(() =>
		expect(frames).toContainEqual(expect.objectContaining({ type: "live", subscriptionId: "source", reset: true })),
	);
	let id = 0;
	const send = async (input: object = standard, type = "review") => {
		const intentId = `probe-${++id}`;
		await pair.client.write({ type, intentId, input, expectedOrdinal: source.session.sessionManager.getOrdinal() });
		return vi.waitFor(
			() => {
				for (const frame of frames) {
					if ((frame.type === "accepted" || frame.type === "rejected") && frame.intentId === intentId)
						return frame;
				}
				throw new Error("No intent reply");
			},
			{ timeout: 5000 },
		);
	};
	const respond = (beforeReply?: () => Promise<void>) =>
		harness.faux.setResponses([
			async () => {
				await beforeReply?.();
				return fauxAssistantMessage(
					fauxToolCall("report_review_candidates", { summary: "None", candidates: [], limitations: [] }),
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.ts" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				fauxToolCall("report_review_verification", {
					summary: "Done",
					assessment: "complete",
					decisions: [],
					priorFindingDecisions: [],
					limitations: [],
				}),
				{ stopReason: "toolUse" },
			),
		]);
	respond();
	const start = async (input: object = standard, type = "review") => {
		const frame = await send(input, type);
		if (frame.type !== "accepted") throw new Error(JSON.stringify(frame));
		return (frame.result as { workId: string }).workId;
	};
	// Attachment sends an empty work value. Keep the run open through the first coalesced progress update.
	const expectLiveProgress = (workId: string) =>
		vi.waitFor(() => {
			for (const frame of frames) {
				if (frame.type !== "live" || frame.subscriptionId !== "source") continue;
				for (const item of frame.items) {
					if (
						item.type === "set" &&
						item.key === `work/${workId}` &&
						item.value.kind === "work" &&
						item.value.progress
					)
						return;
				}
			}
			throw new Error(`Missing live progress for ${workId}`);
		});
	return { ...policy, root, source, harness, frames, expectLiveProgress, connection, send, start, respond, log };
}
