/** #1581: a remote path made before a cut must not become a host path at the send. */
import * as Path from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import {
	CONTENT_TEXT_MAX_SCALARS,
	emptyLiveFold,
	foldLiveFrame,
	type HostFrame,
	type LiveItem,
	REMOTE_CAPABILITIES,
	type ToolPresentation,
} from "@hansjm10/volt-protocol";
import fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import {
	createIrohRemoteProjectionSanitizer,
	type IrohRemoteSanitizerOptions,
} from "../../../src/core/remote/iroh/sanitizer.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { presentationChange } from "../../../src/core/ui/presentation-state.ts";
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

async function setup(workspacePath: string) {
	const harness = await createHostHarness({ whenUnattached: "keep" });
	onTestFinished(() => harness.cleanup());
	const conversation = await harness.openStartup();
	const connect = async () => {
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant,
			redaction: { workspacePath },
			redirect: {},
		});
		const phone = connectRemotePhone(pair.phone);
		await phone.hello();
		await phone.subscribe(conversation.id);
		onTestFinished(async () => {
			await connection.close();
			await phone.close();
		});
		return phone;
	};
	return { conversation, writer: conversation.session.sessionWriter, connect };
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
			const repeated = windows || wholeDrive ? [] : workspacePath.slice(1).split("/");
			fc.assert(
				fc.property(names, fc.constantFrom("see ", "(", "=", ""), fc.boolean(), (parts, before, repeat) => {
					const tail = [...(repeat ? repeated : []), ...parts, "a.ts"];
					const path = workspacePath + (wholeDrive ? "" : sep) + tail.join(sep);
					const text = before + path;
					expect(send({ path, text })).toEqual({
						path: `/workspace/${tail.join("/")}`,
						text: wholeDrive ? text : `${before}/workspace${sep}${tail.join(sep)}`,
					});
				}),
				{ seed: 1581, numRuns: 500 },
			);
		},
	);

	it("keeps a directly repeated hierarchy but replaces a separate root after a file name", () => {
		rules.platform = "posix";
		const send = throughBoth({ workspacePath: root });
		const path = `${root}${root}/a.py`;
		expect(send({ path, text: `edit ${path}, ${file}${root}/b.py` })).toEqual({
			path: "/workspace/workspace/foo/a.py",
			text: `edit /workspace/workspace/foo/a.py, ${shown}/workspace/b.py`,
		});
	});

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
						presentation: {
							title: `edit ${file}${cut}`,
							body: [
								{
									type: "text",
									text: [{ text: "/workspace/", bold: true }, { text: `foo/foo/__init__.py${cut}` }],
								},
							],
						},
						partial: { content: [{ type: "text", text: `\uFDD0 ${file}` }] },
					},
				],
			});
			expect(frame).toMatchObject({
				items: [
					{
						args: { path: shown },
						presentation: { title: `edit ${shown}${cut}`, body: [{ type: "text", text: `${shown}${cut}` }] },
						partial: { content: [{ text: expect.stringContaining(shown) }] },
					},
				],
			});
			expect(JSON.stringify(frame)).not.toContain("\uFDD0");
		},
	);

	it("folds marker-free deltas and patches and maps visible options back to their raw values", () => {
		const redactor = remoteProfile({
			grant,
			redaction: { workspacePath: root },
		}).redactor();
		let fold = emptyLiveFold(1);
		let seq = 0;
		const send = (...items: LiveItem[]) => {
			const sent = redactor.redact({ type: "live", subscriptionId: "sub", basedOn: 1, seq: ++seq, items });
			if (sent?.type !== "live") return;
			expect(JSON.stringify(sent)).not.toContain("\ufdd0");
			fold = foldLiveFrame(fold, sent);
			return sent.items;
		};
		const raw = "/work\uFDD0space/foo/foo/__init__.py";
		send(
			{ type: "assistant_start", message: fauxAssistantMessage([]) },
			{ type: "assistant_delta", event: { type: "text_start", contentIndex: 0 } },
		);
		for (const delta of [raw.slice(0, 7), raw.slice(7), "\n", `${raw} `]) {
			send({ type: "assistant_delta", event: { type: "text_delta", contentIndex: 0, delta } });
		}
		expect(fold.assistant?.message.content[0]).toMatchObject({ text: `${shown}\n${shown} ` });
		const first: ToolPresentation = {
			title: `edit ${raw} …`,
			body: [{ type: "terminal", key: "out", lines: [raw] }],
		};
		const next: ToolPresentation = { ...first, body: [{ type: "terminal", key: "out", lines: [raw, raw] }] };
		const change = presentationChange(first, next);
		if (!change || !("patch" in change)) throw new Error("Expected a patch");
		const started = send({
			type: "tool",
			op: "start",
			toolName: "edit",
			toolCallId: "t",
			presentation: first,
			partial: { content: [fauxText("/\ufdd0workspace/foo/foo/__init__.py")] },
			args: { nested: { [file]: 1, "/\ufdd0workspace/foo/foo/__init__.py": 2 } },
		});
		expect(started).toMatchObject([
			{
				partial: { content: [fauxText(shown)] },
				args: { nested: { [shown]: 1, [`${shown} (2)`]: 2 } },
			},
		]);
		send({ type: "tool", op: "update", toolName: "edit", toolCallId: "t", patch: change.patch });
		expect(fold.tools.get("t")?.presentation).toMatchObject({
			title: `edit ${shown} …`,
			body: [{ lines: [shown, shown] }],
		});
		send({
			type: "set",
			key: "host_request/q",
			value: { kind: "host_request", requestId: "q", request: { kind: "select", title: "Choose", options: [raw] } },
		});
		expect(fold.values.get("host_request/q")).toMatchObject({ request: { options: [shown] } });
		expect(redactor.response("q", { value: shown })).toEqual({ value: raw });
	});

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
		expect(
			profile.redactor().redact({
				type: "result",
				queryId: "q",
				data: profile.projection.source({ ...data, text: `${data.text}!` }),
			}),
		).toMatchObject({ type: "query_error" });
		const sent = throughBoth({ workspacePath: root })({
			"\uFDD0": `\uFDD0 ${file}`,
			path: "/work\uFDD0space/foo/foo/__init__.py",
			[file]: file,
			id: file,
			key: file,
		});
		expect(JSON.stringify(sent)).not.toContain("\uFDD0");
		expect(sent).toMatchObject({ "": ` ${shown}`, [shown]: shown, path: shown, id: shown, key: shown });
	});

	it("echoes the client's opaque query id but finishes paths and literal markers in the result", () => {
		const profile = remoteProfile({ grant, redaction: { workspacePath: root } });
		const queryId = `q\uFDD0${file}`;
		const data = { path: `${profile.projection.source(file)} ${file}`, text: `\uFDD0 ${file}` };
		const frame = profile.redactor().redact({ type: "result", queryId, data });
		expect(frame).toMatchObject({ queryId, data: { path: `${shown} ${shown}` } });
		expect(frame?.type === "result" && JSON.stringify(frame.data)).not.toContain("\uFDD0");
	});

	it("sends the same user and edit paths in entries, history and a fresh snapshot", async () => {
		const { conversation, writer, connect } = await setup(root);
		const phone = await connect();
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
			(frame): frame is Extract<HostFrame, { type: "entry" }> => frame.type === "entry" && frame.entry.id === toolId,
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
		expect(conversation.session.sessionManager.getCommittedEntry(userId)).toMatchObject({
			message: { content: `edit ${file} \uFDD0` },
		});
		const next = await connect();
		expect(next.frames.find((frame) => frame.type === "snapshot")).toMatchObject({
			state: { entries: expect.arrayContaining(views) },
		});
		expect(JSON.stringify([phone.frames, next.frames])).not.toContain("\uFDD0");
	});

	it("keeps mapped paths when projecting already cut MCP text", async () => {
		const { writer, connect } = await setup(root);
		const phone = await connect();
		const entryId = await writer.appendMessage({
			role: "toolResult",
			toolCallId: "call",
			toolName: "mcp",
			content: [fauxText(`${file} /workspace/fo…`)],
			isError: false,
			timestamp: 1,
		});
		expect(await phone.query("content", { entryId })).toMatchObject({ data: { content: { text: `${shown} …` } } });
	});

	it("pages content and work output in visible scalars across the mapped slash", async () => {
		const { conversation, writer, connect } = await setup(root);
		const phone = await connect();
		const limit = CONTENT_TEXT_MAX_SCALARS;
		const before = `${"\u{10400}".repeat(limit - 2)} `;
		const raw = `${before}${file} \ufdd0${file}`;
		const expected = Array.from(`${before}${shown} ${shown}`);
		const entryId = await writer.appendMessage({ role: "user", content: raw, timestamp: 1 });
		const frame = await phone.waitFor(
			(item): item is Extract<HostFrame, { type: "entry" }> => item.type === "entry" && item.entry.id === entryId,
		);
		expect(frame.entry).toMatchObject({ view: { text: `${before}/`, truncated: true } });
		const output = vi
			.spyOn(conversation.work, "output")
			.mockReturnValue({ text: raw, final: true, truncated: false });
		try {
			for (const start of [0, limit - 1, limit, limit + 3, expected.length + 1]) {
				const page = {
					text: expected.slice(start, start + limit).join(""),
					offset: Math.min(start, expected.length),
					nextOffset: start + limit < expected.length ? start + limit : null,
					totalScalars: expected.length,
				};
				expect(await phone.query("content", { entryId, offset: start })).toMatchObject({
					type: "result",
					data: { content: page },
				});
				expect(await phone.query("work_output", { workId: entryId, offset: start })).toMatchObject({
					type: "result",
					data: { ...page, truncated: false, final: true },
				});
			}
		} finally {
			output.mockRestore();
		}
		const last = "z".repeat(limit - shown.length);
		const assistant = await writer.appendMessage(fauxAssistantMessage([fauxThinking(file), fauxText(last)]));
		const sent = await phone.waitFor(
			(item): item is Extract<HostFrame, { type: "entry" }> => item.type === "entry" && item.entry.id === assistant,
		);
		expect(sent.entry).toMatchObject({
			view: { truncated: false, parts: [{ text: shown }, { text: last, truncated: false }] },
		});
		expect(JSON.stringify(phone.frames)).not.toContain("\uFDD0");
	});

	it("does not turn the middle of a relative path into a root when a page starts at its slash", async () => {
		const { conversation, writer, connect } = await setup("/app");
		const phone = await connect();
		const text = "src/app/page.tsx /app/a.ts";
		const entryId = await writer.appendMessage({ role: "user", content: text, timestamp: 1 });
		vi.spyOn(conversation.work, "output").mockReturnValue({ text, final: true, truncated: false });
		const page = {
			text: "/app/page.tsx /workspace/a.ts",
			offset: 3,
			totalScalars: "src/app/page.tsx /workspace/a.ts".length,
		};
		expect(await phone.query("content", { entryId, offset: 3 })).toMatchObject({ data: { content: page } });
		expect(await phone.query("work_output", { workId: entryId, offset: 3 })).toMatchObject({ data: page });
	});

	it.each([false, true])("projects titles and previews before truncation (worktree relay: %s)", async (relay) => {
		const harness = await createHostHarness();
		try {
			const workspace = { name: "ws", path: root };
			const agentDir = harness.tempDir;
			const stateManager = new IrohRemoteHostStateManager();
			await stateManager.upsertWorkspace(workspace);
			const checkout = Path.join(agentDir, "worktrees", "--ws--", "topic");
			if (relay)
				await stateManager.upsertWorktree({
					id: "topic",
					workspaceName: workspace.name,
					path: checkout,
					sourceRootRelativePath: "app",
					branch: "volt/topic",
					createdAt: 1,
					sessionIds: ["other-page"],
				});
			const workspaceSessions = new WorkspaceSessions({
				agentDir,
				workspaces: () => [workspace],
				worktrees: () => stateManager.listWorktrees(),
			});
			const session = await SessionManager.create(relay ? checkout : root, workspaceSessions.sessionDir);
			const source = relay ? `${checkout}/app/a.py` : `${root}/foo/a.py`;
			const visible = relay ? "/workspace/app/app/a.py" : "/workspace/foo/a.py";
			const padding = "\u{10400}".repeat(160);
			try {
				await session.logWriter.appendMessage({ role: "user", content: `open ${source} ${padding}`, timestamp: 1 });
				await session.logWriter.appendSessionInfo(`fix ${source}`);
			} finally {
				await session.closePersistence();
			}
			const page = await listRemoteWorkspaceSessions(
				{ agentDir, workspaceSessions, stateManager },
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
				relay ? "other-page" : undefined,
			);
			const redaction = relay
				? {
						workspacePath: checkout,
						remoteWorkspacePath: "/workspace/app",
						additionalRedactedPaths: [root, Path.join(agentDir, "worktrees")],
					}
				: { workspacePath: root };
			const redactor = remoteProfile({ grant, redaction }).redactor();
			expect(redactor.redact({ type: "result", queryId: "q", data: page }, "sessions")).toMatchObject({
				data: {
					sessions: [
						{
							sessionName: `fix ${visible}`,
							firstMessage: Array.from(`open ${visible} ${padding}`).slice(0, 160).join(""),
						},
					],
				},
			});
		} finally {
			await harness.cleanup();
		}
	});
});
