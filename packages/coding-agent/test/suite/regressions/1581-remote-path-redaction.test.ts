/** #1581: a remote path made before a cut must not become a host path at the send. */
import type * as Path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { type HostFrame, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import {
	createIrohRemoteProjectionSanitizer,
	type IrohRemoteSanitizerOptions,
} from "../../../src/core/remote/iroh/sanitizer.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { listRemoteWorkspaceSessions } from "../../../src/daemon/remote-intents.ts";
import { WorkspaceSessions } from "../../../src/daemon/workspace-sessions.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness } from "../host-harness.ts";

// Exercise both path dialects on every host, as in remote-sanitizer.property.test.ts.
const rules = vi.hoisted(() => ({ platform: undefined as "win32" | "posix" | undefined }));
vi.mock("node:path", async (importOriginal) => {
	const path = await importOriginal<typeof Path>();
	const active = () => (rules.platform ? path[rules.platform] : path);
	return {
		...path,
		isAbsolute: (value: string) => active().isAbsolute(value),
		relative: (from: string, to: string) => active().relative(from, to),
		resolve: (...parts: string[]) => active().resolve(...parts),
		get sep() {
			return active().sep;
		},
	};
});
afterEach(() => {
	rules.platform = undefined;
	vi.restoreAllMocks();
});

const grant = { schemaVersion: 1 as const, revision: 1, capabilities: [...REMOTE_CAPABILITIES] };
const root = "/workspace/foo";
const file = `${root}/foo/__init__.py`;
const shown = "/workspace/foo/__init__.py";

function throughBoth(redaction: IrohRemoteSanitizerOptions) {
	const profile = remoteProfile({ grant, redaction });
	const redactor = profile.redactor();
	return (value: unknown) => {
		const frame = redactor.redact({ type: "result", queryId: "q", data: profile.projection.source(value) });
		if (frame?.type !== "result") throw new Error("Expected a result");
		return frame.data;
	};
}

describe("remote paths at the send", () => {
	it.each([root, "/workspace", "/", "/home/bob/repo", "/app", "D:\\repo", "D:\\"])(
		"preserves the names below %s in text and path fields",
		(workspacePath) => {
			const windows = workspacePath.startsWith("D:");
			rules.platform = windows ? "win32" : "posix";
			vi.spyOn(process, "cwd").mockReturnValue(windows ? "D:\\work" : "/work");
			const sep = windows ? "\\" : "/";
			const wholeDrive = workspacePath.endsWith(sep);
			const send = throughBoth({ workspacePath });
			const names = fc.array(fc.constantFrom("app", "foo", "src", "two words", "café"), { maxLength: 5 });
			fc.assert(
				fc.property(names, fc.constantFrom("see ", "(", "=", ""), (parts, before) => {
					const tail = [...parts, "a.ts"];
					const path = workspacePath + (wholeDrive ? "" : sep) + tail.join(sep);
					const text = before + path;
					expect(send({ path, text })).toEqual({
						path: `/workspace/${tail.join("/")}`,
						text: wholeDrive ? text : `${before}/workspace${sep}${tail.join(sep)}`,
					});
				}),
				{ seed: 1581, numRuns: 200 },
			);
		},
	);

	it("recognizes a single POSIX folder only at path starts, preserving file URL slashes", () => {
		rules.platform = "posix";
		const send = throughBoth({ workspacePath: "/app" });
		const unchanged = ["src/app/page.tsx", "/srv/app/x.ts", "https://x.dev/app/x", "-I/app/include"];
		expect(send(unchanged)).toEqual(unchanged);
		for (const prefix of ["", "see ", "'", '"', "(", "[", "=", "x:", ",", "file://"]) {
			expect(send(`${prefix}/app/app/main.py`)).toBe(`${prefix}/workspace/app/main.py`);
		}
	});

	it("distinguishes the parent checkout from a remote path and keeps the worktree subfolder once", () => {
		const workspacePath = "/home/bob/worktrees/check";
		const parent = { workspacePath, additionalRedactedPaths: [root] };
		expect(throughBoth(parent)({ path: `${root}/src/a.ts` })).toEqual({ path: "/workspace/src/a.ts" });
		const tree = { workspacePath, additionalRedactedPaths: ["/workspace"], remoteWorkspacePath: "/workspace/app" };
		const path = `${workspacePath}/src/a.ts`;
		expect(throughBoth(tree)({ path, text: path })).toEqual({
			path: "/workspace/app/src/a.ts",
			text: "/workspace/app/src/a.ts",
		});
		expect(createIrohRemoteProjectionSanitizer(tree).sanitizeText(path)).toBe("/workspace/app/src/a.ts");
	});

	it.each(["", "…", String.raw`\u2026`])(
		"keeps live edit titles and tool output aligned with args, cut with %j",
		(cut) => {
			const profile = remoteProfile({ grant, redaction: { workspacePath: root } });
			const frame = profile.redactor().redact({
				type: "live",
				subscriptionId: "s",
				basedOn: 1,
				seq: 1,
				items: [
					{
						type: "tool",
						op: "start",
						toolCallId: "call",
						toolName: "edit",
						args: { path: file },
						presentation: { title: `edit ${file}${cut}` },
						partial: { content: [{ type: "text", text: `\uFDD0 ${file}` }] },
					},
				],
			});
			expect(frame).toMatchObject({
				items: [
					{
						args: { path: shown },
						presentation: { title: `edit ${shown}${cut}` },
						partial: { content: [{ text: expect.stringContaining(shown) }] },
					},
				],
			});
			expect(JSON.stringify(frame)).not.toContain("\uFDD0");
		},
	);

	it("finishes streamed tool arguments and identifiers before the client folds them", () => {
		const profile = remoteProfile({ grant, redaction: { workspacePath: root } });
		const call = { ...fauxToolCall("edit", {}), id: "call\uFDD0" };
		const fields = { contentIndex: 0, id: call.id, name: call.name };
		const frame = profile.redactor().redact({
			type: "live",
			subscriptionId: "s",
			basedOn: 1,
			seq: 1,
			items: [
				{ type: "assistant_start", message: fauxAssistantMessage(call) },
				{ type: "assistant_delta", event: { type: "toolcall_start", ...fields } },
				{
					type: "assistant_delta",
					event: {
						type: "toolcall_delta",
						...fields,
						argsTextDelta: JSON.stringify({ path: file, text: "\uFDD0" }),
					},
				},
			],
		});
		if (frame?.type !== "live") throw new Error("Expected streaming arguments");
		expect(frame.items.at(-1)).toMatchObject({ event: { argsTextDelta: expect.stringContaining(shown) } });
		expect(JSON.stringify(frame)).not.toContain("\uFDD0");
	});

	it("fits the final wire value, including when a literal marker appears in text or keys", () => {
		const data = { path: file, text: `see ${file}` };
		const expected = { type: "result", queryId: "q", data: { path: shown, text: `see ${shown}` } };
		const frameBytes = Buffer.byteLength(JSON.stringify(expected));
		const profile = remoteProfile({ grant, redaction: { workspacePath: root }, limits: { frameBytes } });
		expect(
			profile.redactor().redact({ type: "result", queryId: "q", data: profile.projection.source(data) }),
		).toEqual(expected);
		const sent = throughBoth({ workspacePath: root })({
			"\uFDD0": `\uFDD0 ${file}`,
			[file]: file,
			id: file,
			key: file,
		});
		expect(JSON.stringify(sent)).not.toContain("\uFDD0");
		expect(sent).toMatchObject({ [shown]: shown, id: shown, key: shown });
	});

	it("echoes the client's opaque query id but finishes paths and literal markers in the result", () => {
		const profile = remoteProfile({ grant, redaction: { workspacePath: root } });
		const queryId = `q\uFDD0${file}`;
		const data = { path: `${profile.projection.source(file)} ${file}`, text: `\uFDD0 ${file}` };
		const frame = profile.redactor().redact({ type: "result", queryId, data });
		expect(frame).toMatchObject({ queryId, data: { path: `${shown} ${shown}` } });
		expect(frame?.type === "result" && JSON.stringify(frame.data)).not.toContain("\uFDD0");
	});

	it("sends the same user and edit paths in entries, history, paged content and a fresh snapshot", async () => {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		try {
			const conversation = await harness.openStartup();
			const connect = async () => {
				const pair = createIrohStreamPair();
				const connection = serveIrohRemoteConnection({
					host: harness.host,
					conversation,
					stream: pair.host,
					grant,
					redaction: { workspacePath: root },
					redirect: {},
				});
				const phone = connectRemotePhone(pair.phone);
				await phone.hello();
				await phone.subscribe(conversation.id);
				return { phone, connection };
			};
			const { phone, connection } = await connect();
			const writer = conversation.session.sessionWriter;
			const userId = await writer.appendMessage({ role: "user", content: `edit ${file} \uFDD0`, timestamp: 1 });
			const call = fauxToolCall("edit", { path: file, edits: [{ oldText: "a", newText: "b" }] });
			await writer.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			const toolId = await writer.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			});
			await phone.waitFor(
				(frame): frame is Extract<HostFrame, { type: "entry" }> =>
					frame.type === "entry" && frame.entry.id === toolId,
			);
			const views = [userId, toolId].map((id) =>
				expect.objectContaining({
					id,
					view: expect.objectContaining({ text: expect.stringContaining(`edit ${shown}`) }),
				}),
			);
			expect(phone.frames.flatMap((frame) => (frame.type === "entry" ? [frame.entry] : []))).toEqual(
				expect.arrayContaining(views),
			);
			expect(await phone.query("history", { before: phone.position() + 1, limit: 10 })).toMatchObject({
				data: { entries: expect.arrayContaining(views) },
			});
			const long = `${"x".repeat(11_995)} `;
			const entryId = await writer.appendMessage({ role: "user", content: long + file, timestamp: 4 });
			const text = long + shown;
			for (const offset of [0, 12000]) {
				expect(await phone.query("content", { entryId, offset })).toMatchObject({
					data: {
						content: {
							text: text.slice(offset, offset + 12000),
							totalScalars: text.length,
							nextOffset: offset === 0 ? 12000 : null,
						},
					},
				});
			}
			await connection.close();
			const next = await connect();
			expect(next.phone.frames.find((frame) => frame.type === "snapshot")).toMatchObject({
				state: { entries: expect.arrayContaining(views) },
			});
			expect(JSON.stringify([phone.frames, next.phone.frames])).not.toContain("\uFDD0");
			await next.connection.close();
		} finally {
			await harness.cleanup();
		}
	});

	it("redacts stored session names and first messages before truncation and sends them once", async () => {
		const harness = await createHostHarness();
		try {
			const workspace = { name: "ws", path: root };
			const agentDir = harness.tempDir;
			const workspaceSessions = new WorkspaceSessions({
				agentDir,
				workspaces: () => [workspace],
				worktrees: async () => [],
			});
			const session = await SessionManager.create(root, workspaceSessions.sessionDir);
			try {
				await session.logWriter.appendMessage({ role: "user", content: `open ${file}`, timestamp: 1 });
				await session.logWriter.appendSessionInfo(`fix ${root}/foo/a.py`);
			} finally {
				await session.closePersistence();
			}
			const page = await listRemoteWorkspaceSessions(
				{ agentDir, workspaceSessions, stateManager: new IrohRemoteHostStateManager() },
				{
					ok: true,
					allowTools: "read",
					paired: true,
					pairingSecretConsumed: false,
					workspace,
					workspaceNames: ["ws"],
					workspaces: [{ name: "ws", status: "available" }],
					client: {
						nodeId: "phone",
						label: "phone",
						allowedWorkspaces: ["ws"],
						allowedTools: "read",
						rpcGrant: grant,
						pairedAt: 1,
						lastSeenAt: 2,
					},
				},
				{ start: 0 },
			);
			const redactor = remoteProfile({ grant, redaction: { workspacePath: root } }).redactor();
			expect(redactor.redact({ type: "result", queryId: "q", data: page }, "sessions")).toMatchObject({
				data: { sessions: [{ sessionName: "fix /workspace/foo/a.py", firstMessage: `open ${shown}` }] },
			});
		} finally {
			await harness.cleanup();
		}
	});
});
