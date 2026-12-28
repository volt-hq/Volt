import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clientInputRecovery } from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient, type ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { PromptPreflightResult } from "../../../src/core/agent-session.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { loadSkillsFromDir } from "../../../src/core/skills.ts";
import { queueOf } from "../../utilities/session-reads.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, getMessageText, getUserTexts, type HarnessOptions } from "../harness.ts";
import { connectRelayedPhone, createTuiHarness, relayPhone, relayPreamble, type TuiHarness } from "../tui-harness.ts";

const name = "release-2092";
const command = `/skill:${name} 0.4`;
const frontmatter = `---\nname: ${name}\ndescription: Release notes\n---\n`;
const faults = ["missing", "directory"] as const;
type Fault = (typeof faults)[number];
const cleanups: Array<() => void | Promise<void>> = [];
let file: string;

beforeEach(() => {
	const external = mkdtempSync(join(tmpdir(), "volt-2092-private-"));
	cleanups.push(() => rmSync(external, { recursive: true, force: true }));
	file = join(external, name, "SKILL.md");
	mkdirSync(dirname(file));
	writeFileSync(file, `${frontmatter}Original instructions.\n`);
});

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

function breakSkill(fault: Fault): void {
	renameSync(file, `${file}.moved`);
	if (fault === "directory") mkdirSync(file);
}

function failure(fault: Fault): string {
	const reason = fault === "missing" ? "file not found" : "expected a file, found a directory";
	return `Cannot read skill "${name}": ${reason}. Restore the file or run /reload.`;
}

function expanded(body: string): string {
	return `<skill name="${name}" location="${file}">\nReferences are relative to ${dirname(file)}.\n\n${body}\n</skill>\n\n0.4`;
}

function providerUsers(context: Context): string[] {
	return context.messages.filter((message) => message.role === "user").map(getMessageText);
}

async function local({ extensionFactories = [], ...options }: HarnessOptions = {}) {
	const skills = loadSkillsFromDir({ dir: dirname(file), source: "project" });
	expect(skills.skills).toMatchObject([{ name, filePath: file }]);
	const extensionsResult = await createTestExtensionsResult(extensionFactories, dirname(file));
	const harness = await createHarness({
		...options,
		resourceLoader: { ...createTestResourceLoader({ extensionsResult }), getSkills: () => skills },
	});
	cleanups.push(harness.cleanup);
	return harness;
}

function observe(client: ProtocolClient) {
	const frames: HostFrame[] = [];
	client.onFrame((frame) => frames.push(frame));
	return { client, frames };
}

async function hosted(extension?: ExtensionFactory) {
	const harness = await createTuiHarness({ skillPaths: [file], extension });
	cleanups.push(harness.cleanup);
	const client = await createLoopbackClient(harness.host, harness.startup);
	cleanups.push(() => client.stop());
	const peer = await createLoopbackClient(harness.host, harness.startup, { anchor: false });
	cleanups.push(() => peer.stop());
	const { intents } = await client.query("intents");
	const skill = intents.find((intent) => intent.slash?.name === `skill:${name}`);
	if (!skill) throw new Error("Expected a catalogued skill");
	return {
		harness,
		session: harness.startup.session,
		client,
		observers: [observe(client), observe(peer)],
		skill: skill.name,
	};
}

function phase(frame: HostFrame, busy: boolean): boolean {
	return (
		frame.type === "live" &&
		frame.items.some((item) => item.type === "set" && item.value.kind === "phase" && item.value.busy === busy)
	);
}

function failures(frames: HostFrame[]) {
	return frames.flatMap((frame, index) =>
		frame.type === "entry" && frame.entry.type === "client_input_state" && frame.entry.payload?.state === "failed"
			? [{ index, ordinal: frame.entry.ordinal, ...frame.entry.payload }]
			: [],
	);
}

function expectIdleAfterFailure({ client, frames }: ReturnType<typeof observe>, clientMessageId: string): void {
	const failed = failures(frames);
	expect(failed).toMatchObject([{ clientMessageId }]);
	const idle = frames.findIndex((frame) => phase(frame, false));
	expect(idle).toBeGreaterThan(failed[0]!.index);
	const frame = frames[idle];
	expect(frame?.type === "live" && frame.basedOn).toBeGreaterThanOrEqual(failed[0]!.ordinal);
	expect(client.state.queue).toEqual([]);
	expect(client.isIdle()).toBe(true);
}

/** Start a real turn and keep its first request open while other submissions preflight. */
async function startTurn(harness: TuiHarness, client: ProtocolClient) {
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	cleanups.push(finish.resolve);
	const requests: string[][] = [];
	harness.faux.setResponses([
		async (context) => {
			requests.push(providerUsers(context));
			entered.resolve();
			await finish.promise;
			return fauxAssistantMessage("first answer");
		},
		(context) => {
			requests.push(providerUsers(context));
			return fauxAssistantMessage("second answer");
		},
	]);
	await client.prompt("first");
	await entered.promise;
	return { requests, finish: finish.resolve };
}

function queuedRoutes(skill: string) {
	return [
		...["steer", "followUp"].flatMap((streamingBehavior) => [
			{ type: "prompt", input: { message: command, streamingBehavior } },
			{ type: skill, input: { arguments: "0.4", streamingBehavior } },
		]),
		{ type: "steer", input: { message: command } },
		{ type: "follow_up", input: { message: command } },
	];
}

describe.each(faults)("#2092 catalogued skill file: %s", (fault) => {
	it.each([false, true])("rejects before dispatch and tool execution (transformed: %s)", async (transformed) => {
		const beforeStart = vi.fn();
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }));
		const harness = await local({
			extensionFactories: [
				(volt) => {
					if (transformed) volt.on("input", () => ({ action: "transform", text: command }));
					volt.on("before_agent_start", beforeStart);
				},
			],
			tools: [
				{ name: "count", label: "Count", description: "Count executions", parameters: Type.Object({}), execute },
			],
		});
		const reported = vi.fn();
		harness.session.extensionRunner.onError(reported);
		harness.setResponses([
			(context) =>
				providerUsers(context).includes(command)
					? fauxAssistantMessage(fauxToolCall("count", {}), { stopReason: "toolUse" })
					: fauxAssistantMessage("unexpected"),
			fauxAssistantMessage("done"),
		]);
		breakSkill(fault);
		const preflight: PromptPreflightResult[] = [];
		const submission = harness.session.prompt(transformed ? "prepare release" : command, {
			preflightResult: (result) => preflight.push(result),
		});
		await expect(submission).rejects.toMatchObject({ message: failure(fault) });
		await expect(submission).rejects.not.toHaveProperty("cause");
		expect(preflight).toEqual([{ success: false }]);
		expect(reported).not.toHaveBeenCalled();
		expect(getUserTexts(harness)).toEqual([]);
		expect(beforeStart).not.toHaveBeenCalled();
		expect(harness.faux.state.callCount).toBe(0);
		expect(execute).not.toHaveBeenCalled();
		expect(harness.session.isBusy).toBe(false);
	});

	it("rejects every queued route without interrupting a turn or its follow-up", async () => {
		const { harness, session, client, observers, skill } = await hosted();
		breakSkill(fault);
		const turn = await startTurn(harness, client);
		await client.intent("follow_up", { message: "keep" }, { intentId: "keep" });
		const expected = { steering: [], followUp: [{ clientMessageId: "keep", text: "keep" }], notices: [] };
		expect(queueOf(session)).toEqual(expected);
		const settled = vi.fn();
		const waits = Promise.allSettled(observers.map(({ client }) => client.waitForIdle().then(settled)));
		for (const [index, { type, input }] of queuedRoutes(skill).entries()) {
			const intentId = `queued-${index}`;
			await expect(client.intent(type, input, { intentId })).rejects.toMatchObject({
				reason: { code: "failed", message: failure(fault) },
			});
			const record = session.sessionManager.getClientInput(intentId);
			if (type === "prompt") {
				expect(record).toMatchObject({ state: "failed", error: failure(fault) });
				expect(record?.queuedInput).toBeUndefined();
			} else expect(record).toBeUndefined();
			expect(queueOf(session)).toEqual(expected);
			for (const { client, frames } of observers) {
				expect(client.phase?.busy).toBe(true);
				expect(client.isIdle()).toBe(false);
				expect(frames.some((frame) => phase(frame, false))).toBe(false);
			}
			expect(settled).not.toHaveBeenCalled();
		}
		expect(turn.requests).toEqual([["first"]]);
		turn.finish();
		expect(await waits).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
		expect(turn.requests).toEqual([["first"], ["first", "keep"]]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(session.messages.map(getMessageText)).toEqual(["first", "first answer", "keep", "second answer"]);
	});

	it("sends a paired phone only one safe rejection per invocation, including queued sends", async () => {
		const { harness, session, client, observers, skill } = await hosted();
		const { id, cwd } = harness.startup;
		const phone = await connectRelayedPhone(relayPhone(harness, relayPreamble(id, cwd)), id);
		cleanups.push(() => phone.close());
		breakSkill(fault);
		const outcomes: string[] = [];
		const send = async (type: string, input: object) => {
			await vi.waitFor(() => expect(phone.position()).toBe(session.sessionManager.getOrdinal()));
			const intentId = `phone-${outcomes.length}`;
			outcomes.push(intentId);
			expect(await phone.intent(type, input, { intentId })).toMatchObject({
				type: "rejected",
				reason: { code: "failed", message: failure(fault) },
			});
		};
		await send(skill, { arguments: "0.4" });
		await send("prompt", { message: command });
		expect(harness.faux.state.callCount).toBe(0);
		const turn = await startTurn(harness, client);
		for (const { type, input } of queuedRoutes(skill)) await send(type, input);
		turn.finish();
		await client.waitForIdle();
		await vi.waitFor(() => expect(phone.position()).toBe(session.sessionManager.getOrdinal()));
		expect(turn.requests).toEqual([["first"]]);
		expect(phone.frames.filter((frame) => frame.type === "accepted" || frame.type === "rejected")).toMatchObject(
			outcomes.map((intentId) => ({ type: "rejected", intentId })),
		);
		const persisted = await SessionManager.openReadOnly(session.sessionManager.getSessionRef()!);
		const records = outcomes.flatMap((intentId) => persisted.getClientInput(intentId) ?? []);
		expect(records).toHaveLength(3);
		for (const record of records) expect(record).toMatchObject({ state: "failed", error: failure(fault) });
		for (const frames of [phone.frames, ...observers.map(({ frames }) => frames)]) {
			expect(failures(frames)).toMatchObject(
				records.map(({ clientMessageId, error }) => ({ clientMessageId, error })),
			);
			expect(JSON.stringify(frames)).not.toMatch(/volt-2092-private-|ENOENT|EISDIR|skill_expansion/);
		}
	});
});

describe("#2092 prompt failures", () => {
	it.each([false, true])(
		"releases the turn when the skill loader throws a non-coercible value (identified: %s)",
		async (identified) => {
			const harness = await local();
			const { session, sessionManager } = harness;
			vi.spyOn(session.resourceLoader, "getSkills").mockImplementationOnce(() => {
				throw Object.create(null);
			});
			const options = identified ? { clientMessageId: "loader" } : undefined;
			await expect(session.prompt(command, options)).rejects.toBeInstanceOf(Error);
			expect(session.isBusy).toBe(false);
			if (identified) {
				expect(sessionManager.getClientInput("loader")).toMatchObject({
					state: "failed",
					error: "Client input failed",
				});
			}
			await session.waitForIdle();
			expect(harness.faux.state.callCount).toBe(0);
			harness.setResponses([fauxAssistantMessage("done")]);
			await session.prompt("fresh input", { clientMessageId: "fresh" });
			expect(getUserTexts(harness)).toEqual(["fresh input"]);
		},
	);

	it.each([false, true])(
		"replays the failure, never the prompt, even after reopening (input hook: %s)",
		async (hook) => {
			const onInput = vi.fn(() => ({ action: "continue" as const }));
			const extensionFactories: ExtensionFactory[] = hook ? [(volt) => volt.on("input", onInput)] : [];
			const harness = await local({ log: "sqlite", extensionFactories });
			const { session, sessionManager } = harness;
			breakSkill("missing");
			const options = { clientMessageId: "stuck" };
			const error = failure("missing");
			await expect(session.prompt(command, options)).rejects.toThrow(error);
			const record = sessionManager.getClientInput("stuck");
			expect(record).toMatchObject({ state: "failed", error });
			expect(record?.canonicalEntryId).toBeUndefined();
			expect(record?.queuedInput).toBeUndefined();
			await expect(session.prompt(command, options)).rejects.toThrow(error);
			writeFileSync(file, `${frontmatter}Changed instructions.\n`);
			await expect(session.prompt(command, options)).rejects.toThrow(error);
			expect(getUserTexts(harness)).toEqual([]);
			expect(harness.faux.state.callCount).toBe(0);
			const ref = sessionManager.getSessionRef()!;
			session.dispose();
			await session.waitForClosed();
			const reopened = await SessionManager.open(ref, harness.tempDir);
			expect(reopened.getClientInput("stuck")).toEqual(record);
			expect(clientInputRecovery(reopened.getConversationState())).toEqual({ kind: "idle", records: [] });
			const replacement = await local({ sessionManager: reopened, extensionFactories });
			await replacement.session.resumeRecoveredClientInputs();
			await expect(replacement.session.prompt(command, options)).rejects.toThrow(error);
			expect(onInput).toHaveBeenCalledTimes(hook ? 1 : 0);
			expect(replacement.faux.state.callCount).toBe(0);
			replacement.setResponses([fauxAssistantMessage("resumed")]);
			await replacement.session.prompt("fresh input", { clientMessageId: "fresh" });
			expect(getUserTexts(replacement)).toEqual(["fresh input"]);
		},
	);

	describe.each([false, true])("with input hook: %s", (hook) => {
		it.each(["skill", "auth"])(
			"commits the %s failure before the reservation goes idle on both clients",
			async (kind) => {
				const { session, client, observers } = await hosted(
					hook ? (volt) => volt.on("input", () => ({ action: "continue" })) : undefined,
				);
				breakSkill("missing");
				if (kind === "auth") vi.spyOn(session.modelRegistry, "hasConfiguredAuth").mockReturnValue(false);
				await expect(
					client.prompt(kind === "skill" ? command : "ordinary", { clientMessageId: "reserved" }),
				).rejects.toMatchObject({
					reason: {
						code: "failed",
						message: kind === "skill" ? failure("missing") : expect.stringContaining("No API key found"),
					},
				});
				for (const observer of observers) {
					expect(observer.frames.some((frame) => phase(frame, true))).toBe(true);
					expectIdleAfterFailure(observer, "reserved");
					await observer.client.waitForIdle();
				}
			},
		);
	});

	it("publishes idle again when the queued skill's input hook outlives the active turn", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, session, client, observers } = await hosted((volt) => {
			volt.on("input", async (event) => {
				if (event.text === command) {
					entered.resolve();
					await release.promise;
				}
				return { action: "continue" };
			});
		});
		cleanups.push(release.resolve);
		breakSkill("missing");
		const turn = await startTurn(harness, client);
		const pending = client.prompt(command, { clientMessageId: "late", streamingBehavior: "followUp" });
		await entered.promise;
		expect(session.sessionManager.getClientInput("late")?.state).toBe("started");
		turn.finish();
		await vi.waitFor(() => {
			for (const { client, frames } of observers) {
				expect(frames.some((frame) => phase(frame, false))).toBe(true);
				expect(client.phase?.busy).toBe(false);
				expect(client.state.queue).toMatchObject([{ clientMessageId: "late", state: "started" }]);
				expect(client.isIdle()).toBe(false);
			}
		});
		for (const { frames } of observers) frames.length = 0;
		const waits = Promise.allSettled(observers.map(({ client }) => client.waitForIdle()));
		release.resolve();
		await expect(pending).rejects.toMatchObject({ reason: { code: "failed", message: failure("missing") } });
		for (const observer of observers) expectIdleAfterFailure(observer, "late");
		expect(await waits).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
		expect(turn.requests).toEqual([["first"]]);
		expect(session.messages.map(getMessageText)).toEqual(["first", "first answer"]);
	});
});

describe("#2092 successful expansion and bypasses", () => {
	it("reads the restored file once on explicit retry with a fresh identity", async () => {
		const harness = await local();
		breakSkill("missing");
		await expect(harness.session.prompt(command, { clientMessageId: "initial" })).rejects.toThrow(failure("missing"));
		writeFileSync(file, `${frontmatter}Changed instructions.\n`);
		const requests: string[][] = [];
		harness.setResponses([
			(context) => {
				requests.push(providerUsers(context));
				return fauxAssistantMessage("done");
			},
		]);
		await harness.session.prompt(command, { clientMessageId: "retry" });
		expect(requests).toEqual([[expanded("Changed instructions.")]]);
		expect(getUserTexts(harness)).toEqual(requests[0]);
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("keeps the prepared queued skill after its file moves, including in SQLite recovery", async () => {
		const { harness, session, client } = await hosted();
		const turn = await startTurn(harness, client);
		await client.prompt(command, { clientMessageId: "valid", streamingBehavior: "followUp" });
		breakSkill("missing");
		const message = expanded("Original instructions.");
		const persisted = await SessionManager.openReadOnly(session.sessionManager.getSessionRef()!);
		expect(clientInputRecovery(persisted.getConversationState()).records).toMatchObject([
			{ clientMessageId: "valid", queuedInput: { delivery: "follow_up", message } },
		]);
		turn.finish();
		await client.waitForIdle();
		expect(turn.requests).toEqual([["first"], ["first", message]]);
	});

	it("passes unknown and expansion-disabled commands through and lets an input hook handle a known skill", async () => {
		const handled = vi.fn();
		const harness = await local({
			extensionFactories: [
				(volt) =>
					volt.on("input", (event) => {
						if (event.text !== command || event.source === "extension") return { action: "continue" };
						handled();
						return { action: "handled" };
					}),
			],
		});
		breakSkill("missing");
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("/skill:unknown");
		await harness.session.prompt(command, { expandPromptTemplates: false, source: "extension" });
		await harness.session.prompt(command);
		expect(handled).toHaveBeenCalledOnce();
		expect(getUserTexts(harness)).toEqual(["/skill:unknown", command]);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("runs a colliding extension command alias before input hooks and skill expansion", async () => {
		const invoked: string[] = [];
		const input = vi.fn();
		const harness = await local({
			extensionFactories: [
				(volt) => {
					volt.registerCommand(name, { handler: async () => {} });
					volt.on("input", input);
				},
				{
					id: "skill",
					factory: (volt) =>
						volt.registerCommand(name, {
							handler: async (args) => {
								invoked.push(args);
							},
						}),
				},
			],
		});
		breakSkill("missing");
		await harness.session.prompt(command);
		expect(invoked).toEqual(["0.4"]);
		expect(input).not.toHaveBeenCalled();
		expect(harness.faux.state.callCount).toBe(0);
	});
});
