/**
 * The user's global settings let paired remote devices invoke extension
 * commands their extensions did not mark remote-safe
 * (`extensions.<id>.remoteSafeCommands`): the device sees each listed command
 * as an intent and invokes it by intent or slash text, where the handler sees
 * `ctx.invokedBy` as `"remote"`. Commands the settings do not list stay local.
 * Only a local client reads and changes the list (`extension_remote_commands`,
 * `set_extension_remote_commands`); a paired device can do neither.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxText } from "@hansjm10/volt-ai";
import { type HostFrame, type IntentDescriptor, REMOTE_CAPABILITIES, type RemoteGrant } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient } from "../../src/client/protocol-client.ts";
import type { CommandInvoker } from "../../src/core/extensions/index.ts";
import { serveIrohRemoteConnection } from "../../src/core/remote/iroh/connection.ts";
import { type Settings, SettingsManager } from "../../src/core/settings-manager.ts";
import { watchConversationSettings } from "../../src/daemon/worker/settings-watcher.ts";
import { createHostHarness, type HostHarness, type HostHarnessOptions } from "../suite/host-harness.ts";
import { createIrohStreamPair } from "../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../utilities/remote-phone.ts";
import { TINY_JPEG_1X1 } from "../utilities/test-images.ts";

const ALL: RemoteGrant = { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] };
const ALLOWED = "extension.command.test-extension.allowed";
const LOCAL = "extension.command.test-extension.local";

const allowing = (commands: string[]): Partial<Settings> => ({
	extensions: { "test-extension": { remoteSafeCommands: commands } },
});

describe("extensions.<id>.remoteSafeCommands", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function setup(globalSettings: Partial<Settings>, beforeCreate?: HostHarnessOptions["beforeCreate"]) {
		const seen: Array<{ command: string; args: string; invokedBy: CommandInvoker }> = [];
		const harness: HostHarness = await createHostHarness({
			whenUnattached: "keep",
			extensionMode: "rpc",
			globalSettings,
			models: [{ id: "faux-1", input: ["text", "image"] }],
			beforeCreate,
			extension: (volt) => {
				for (const command of ["allowed", "local", "declared"]) {
					volt.registerCommand(command, {
						description: `The ${command} command`,
						...(command === "declared" ? { remoteSafe: true } : {}),
						handler: async (args, ctx) => {
							seen.push({ command, args, invokedBy: ctx.invokedBy });
						},
					});
				}
			},
		});
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant: ALL,
			redaction: { workspacePath: conversation.cwd },
			redirect: {},
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await phone.close();
			await connection.close().catch(() => undefined);
		});
		await phone.hello();
		await phone.subscribe(conversation.id);
		return { harness, conversation, phone, seen };
	}

	async function remoteIntents(phone: RemotePhone, conversation: string): Promise<Map<string, IntentDescriptor>> {
		const result = await phone.query("intents", undefined, conversation);
		if (result.type !== "result") throw new Error(`intents query failed: ${JSON.stringify(result.reason)}`);
		const { intents } = result.data as { intents: IntentDescriptor[] };
		return new Map(intents.map((intent) => [intent.name, intent]));
	}

	async function invokeAllowed({ conversation, phone, seen }: Awaited<ReturnType<typeof setup>>) {
		const intents = await remoteIntents(phone, conversation.id);
		expect(intents.get(ALLOWED)).toMatchObject({ remote: "safe", slash: { name: "allowed" } });
		expect(intents.has(LOCAL)).toBe(false);

		await expect(phone.intent(ALLOWED, { arguments: "by intent" })).resolves.toMatchObject({ type: "accepted" });
		await expect(phone.intent("prompt", { message: "/allowed by text" })).resolves.toMatchObject({
			type: "accepted",
		});
		await vi.waitFor(() => expect(seen).toHaveLength(2));
		expect(seen).toEqual(
			expect.arrayContaining([
				{ command: "allowed", args: "by intent", invokedBy: "remote" },
				{ command: "allowed", args: "by text", invokedBy: "remote" },
			]),
		);
	}

	async function expectDenied(phone: RemotePhone, intent: string, slash: string) {
		await expect(phone.intent(intent, {})).resolves.toMatchObject({
			type: "rejected",
			reason: { code: "not_allowed" },
		});
		await expect(phone.intent("prompt", { message: slash })).resolves.toMatchObject({
			type: "rejected",
			reason: { code: "not_allowed" },
		});
	}

	it("lets a paired device invoke a listed command by intent and slash text, and no other", async () => {
		const fixture = await setup(allowing(["allowed"]));
		await invokeAllowed(fixture);
		await expectDenied(fixture.phone, LOCAL, "/local");
		expect(fixture.seen).toHaveLength(2);
	});

	it.each([
		{ malformed: "neither", withheld: false },
		{ malformed: "global", withheld: false },
		{ malformed: "project", withheld: false },
		{ malformed: "project", withheld: true },
		{ malformed: "masked global", withheld: false },
		{ malformed: "repaired project file", withheld: false },
	])(
		"#2062 applies watched removals (malformed: $malformed, initially withheld: $withheld)",
		async ({ malformed, withheld }) => {
			const projectSelects = malformed === "project" || malformed === "masked global";
			const global = {
				...allowing(["allowed"]),
				profiles: { desk: {} },
				defaultProfile: projectSelects ? undefined : "desk",
			};
			const fixture = await setup(global, (manager) => {
				const cwd = manager.getCwd();
				if (malformed === "masked global") {
					writeFileSync(join(cwd, "settings.json"), JSON.stringify({ ...global, defaultProfile: 42 }));
				}
				const dir = join(cwd, ".volt");
				mkdirSync(dir, { recursive: true });
				const project = projectSelects ? { defaultProfile: "desk" } : {};
				writeFileSync(
					join(dir, "settings.json"),
					malformed === "repaired project file" ? "[" : JSON.stringify(project),
				);
			});
			const { conversation, harness, phone, seen } = fixture;
			const local = await createLoopbackClient(harness.host, conversation, { anchor: false });
			cleanups.push(() => local.stop());
			await invokeAllowed(fixture);
			const settings = conversation.session.settingsManager;
			expect(settings.isProjectTrusted()).toBe(true);
			expect(settings.getLoadError("project") !== null).toBe(malformed === "repaired project file");
			expect(await local.query("settings")).toMatchObject({ profile: "desk", blockImages: false });

			const { projectCwd, agentDir } = conversation.services;
			const writer = SettingsManager.create(projectCwd, agentDir);
			const projectPath = join(projectCwd, ".volt", "settings.json");
			let trusted = !withheld;
			const checkTrust = vi.fn(() => trusted);
			const observed = vi.fn();
			const unsubscribe = settings.subscribeExtensionSettings(observed);
			const published = vi.fn();
			const stop = watchConversationSettings(
				conversation,
				(catalog) => {
					if (catalog === "settings") published();
				},
				checkTrust,
			);
			try {
				const from = phone.frames.length;
				if (malformed === "global") {
					writeFileSync(
						join(agentDir, "settings.json"),
						JSON.stringify({ ...global, defaultProfile: { bad: true } }),
					);
				} else if (malformed === "project" || malformed === "repaired project file") {
					writeFileSync(projectPath, JSON.stringify({ defaultProfile: 2062 }));
				} else if (malformed === "masked global") {
					writeFileSync(projectPath, "{}");
				}
				writer.setExtensionRemoteSafeCommands("test-extension", []);
				writer.setBlockImages(true);
				await writer.flush();
				if (withheld) {
					await vi.waitFor(() => expect(checkTrust).toHaveBeenCalled(), { timeout: 5000 });
					expect(published).not.toHaveBeenCalled();
					expect(observed).not.toHaveBeenCalled();
					expect((await remoteIntents(phone, conversation.id)).has(ALLOWED)).toBe(true);
					expect(settings.getBlockImages()).toBe(false);
					trusted = true;
					writeFileSync(projectPath, readFileSync(projectPath));
				}
				await vi.waitFor(() => expect(published).toHaveBeenCalled(), { timeout: 5000 });
				await phone.waitFor(
					(frame): frame is HostFrame => frame.type === "changed" && frame.catalog === "intents",
					{ from },
				);
				expect((await remoteIntents(phone, conversation.id)).has(ALLOWED)).toBe(false);
				await expectDenied(phone, ALLOWED, "/allowed");
				expect(seen).toHaveLength(2);
				const listed = await local.query("extension_remote_commands", { id: "test-extension" });
				expect(listed.commands).toContainEqual(expect.objectContaining({ name: "allowed", access: "local" }));
				expect(settings.getLoadError("project")).toBeNull();
				expect(await local.query("settings")).toMatchObject({ profile: "desk", blockImages: true });
				expect(observed).toHaveBeenCalledOnce();

				published.mockClear();
				writeFileSync(projectPath, readFileSync(projectPath));
				await vi.waitFor(() => expect(published).toHaveBeenCalled(), { timeout: 5000 });
				expect(observed).toHaveBeenCalledOnce();
			} finally {
				stop();
				unsubscribe();
			}

			const requests: Context[] = [];
			harness.faux.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("Done");
				},
			]);
			await local.promptAndWait("Inspect", {
				images: [{ type: "image", mimeType: "image/jpeg", data: TINY_JPEG_1X1 }],
			});
			expect(requests[0]?.messages.at(-1)?.content).toEqual([
				fauxText("Inspect"),
				fauxText("Image reading is disabled."),
			]);
			expect(JSON.stringify(requests)).not.toContain(TINY_JPEG_1X1);
		},
	);

	it("tells the device to refetch its intents when the settings change", async () => {
		const { harness, conversation, phone } = await setup({});
		expect((await remoteIntents(phone, conversation.id)).has(ALLOWED)).toBe(false);

		const from = phone.frames.length;
		writeFileSync(join(harness.tempDir, "settings.json"), JSON.stringify(allowing(["allowed"])));
		await conversation.session.settingsManager.reload();

		await phone.waitFor((frame): frame is HostFrame => frame.type === "changed" && frame.catalog === "intents", {
			from,
		});
		expect((await remoteIntents(phone, conversation.id)).get(ALLOWED)).toMatchObject({ remote: "safe" });
	});

	it("lets a local client read and replace the list, which the device then follows", async () => {
		const { harness, conversation, phone } = await setup(allowing(["local"]));
		const local = await createLoopbackClient(harness.host, conversation, { anchor: false });
		cleanups.push(() => local.stop());

		const listed = await local.query("extension_remote_commands", { id: "test-extension" });
		expect(listed.commands).toEqual([
			{ name: "allowed", description: "The allowed command", access: "local" },
			{ name: "local", description: "The local command", access: "user" },
			{ name: "declared", description: "The declared command", access: "extension" },
		]);

		const from = phone.frames.length;
		await local.intent("set_extension_remote_commands", { id: "test-extension", commands: ["allowed"] });
		expect(JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf-8")).extensions).toEqual(
			allowing(["allowed"]).extensions,
		);
		await phone.waitFor((frame): frame is HostFrame => frame.type === "changed" && frame.catalog === "intents", {
			from,
		});
		const intents = await remoteIntents(phone, conversation.id);
		expect(intents.has(ALLOWED)).toBe(true);
		expect(intents.has(LOCAL)).toBe(false);

		await local.intent("set_extension_remote_commands", { id: "test-extension", commands: [] });
		expect(JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf-8")).extensions).toEqual({});
		await expect(
			local.intent("set_extension_remote_commands", { id: "missing", commands: ["allowed"] }),
		).rejects.toThrow(/No extension "missing"/);
	});

	it("neither shows nor changes the list for a paired device", async () => {
		const { harness, conversation, phone } = await setup({});

		await expect(
			phone.query("extension_remote_commands", { id: "test-extension" }, conversation.id),
		).resolves.toMatchObject({ type: "query_error", reason: { code: "not_allowed" } });
		await expect(
			phone.intent("set_extension_remote_commands", { id: "test-extension", commands: ["allowed", "local"] }),
		).resolves.toMatchObject({ type: "rejected", reason: { code: "not_allowed" } });
		expect(conversation.session.settingsManager.getExtensionRemoteSafeCommands("test-extension")).toEqual([]);
		expect(JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf-8")).extensions).toBeUndefined();
	});
});
