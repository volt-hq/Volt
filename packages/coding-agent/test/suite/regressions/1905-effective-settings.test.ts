/** /settings distinguishes the preference just written from what this conversation actually uses. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getModels, type ImageContent } from "@hansjm10/volt-ai";
import { resetCapabilitiesCache, setCapabilities, type TuiMode } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usesAnthropicSubscription } from "../../../src/core/host/host-notices.ts";
import {
	FileSettingsStorage,
	InMemorySettingsStorage,
	type Settings,
	SettingsManager,
	type WarningSettings,
} from "../../../src/core/settings-manager.ts";
import { getCurrentThemeName } from "../../../src/core/theme/runtime.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { ResumingConnector } from "../resuming-connector.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const BLOCK = "Block images";
const WARNING = "Images can still reach the model.";
const PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
};

interface ModeAccess {
	settingsManager: SettingsManager;
	defaultEditor: { getPaddingX(): number; getAutocompleteMaxVisible(): number };
	chatContainer: TranscriptRows;
}

const harnesses: TuiHarness[] = [];
beforeEach(() => setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true }));
afterEach(async () => {
	vi.restoreAllMocks();
	while (harnesses.length) await harnesses.pop()?.cleanup();
	resetCapabilitiesCache();
});

async function start(
	tuiMode: TuiMode,
	project?: Settings,
	global: Settings = {},
	options: { withImage?: boolean; separateHost?: boolean } = {},
) {
	const harness = await createTuiHarness({
		globalSettings: { quietStartup: true, theme: "dark", lsp: { enabled: false }, ...global },
		models: [{ id: "faux-1", input: ["text", "image"] }, { id: "faux-2" }],
		beforeCreate(manager) {
			if (!project) return;
			const directory = join(manager.getCwd(), ".volt");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "settings.json"), JSON.stringify(project));
		},
		startup: {
			async seed(writer) {
				if (!options.withImage) return;
				// A wide image header lets the transcript use its configured width without upscaling.
				const header = Buffer.from(PNG.data, "base64");
				header.writeUInt32BE(1000, 16);
				header.writeUInt32BE(100, 20);
				await writer.appendMessage(
					fauxAssistantMessage(fauxToolCall("photo", {}, { id: "photo" }), { stopReason: "toolUse" }),
				);
				await writer.appendMessage({
					role: "toolResult",
					toolCallId: "photo",
					toolName: "photo",
					timestamp: Date.now(),
					isError: false,
					content: [{ ...PNG, data: header.toString("base64") }],
				});
			},
		},
	});
	harnesses.push(harness);
	const connector = options.separateHost ? new ResumingConnector(harness.connector) : harness.connector;
	const tui = await harness.startMode({ tuiMode, columns: 130, rows: 40, connector });
	const access = tui.mode as unknown as ModeAccess;
	const { client } = tui.store;
	const saved = (): Settings => JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8"));
	const press = (key: string) => tui.terminal.sendInput(key);
	const open = async (label: string) => {
		await tui.submit("/settings");
		for (const character of label) press(character);
		return waitForScreen(tui, "Type to search", `> ${label}`);
	};
	return { harness, tui, access, client, saved, press, open };
}

const TOGGLE_LABELS = new Set([
	"Auto-compact",
	"Hide thinking",
	"Collapse finished turns",
	"Collapse changelog",
	"Quiet startup",
	"Skill commands",
	"Show hardware cursor",
	"Show images",
	"Auto-resize images",
	"Block images",
	"Clear on shrink",
	"Terminal progress",
	"Program status",
	"Report working directory",
	"Install telemetry",
	"Anthropic extra usage",
]);

function formatExpectedBadge(label: string, value: string): string {
	if (TOGGLE_LABELS.has(label)) {
		if (value === "true") return "● On";
		if (value === "false") return "○ Off";
		return value;
	}
	return `${value} ▾`;
}

function stepChoice(press: (key: string) => void): void {
	press(ENTER);
	press(DOWN);
	press(ENTER);
}

/** Check the selected value, not the requested value mentioned in feedback or a previous chat message. */
async function row(tui: TuiModeFixture, label: string, value: string, ...feedback: string[]): Promise<string> {
	let screen = "";
	await vi.waitFor(async () => {
		screen = await renderedScreen(tui);
		let detailCell: string | undefined;
		for (const line of screen.split("\n")) {
			if (!line.includes("› ")) continue;
			const candidate = line
				.split("│")
				.map((cell) => cell.trim())
				.find((cell) => cell.startsWith("› "));
			if (candidate) {
				detailCell = candidate;
				break;
			}
		}
		expect(detailCell?.replace(/ +/g, " ")).toBe(`› ${label} ${formatExpectedBadge(label, value)}`);
		expect(screen).not.toContain(`Checking ${label}`);
		for (const text of feedback) expect(screen).toContain(text);
	});
	return screen;
}

/** Let the host save the choice but hold its acknowledgement at the client. */
function deferAcknowledgement(tui: TuiModeFixture) {
	const { client } = tui.store;
	const intent = client.intent.bind(client);
	const accepted = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writes = vi.spyOn(client, "intent").mockImplementationOnce(async (...args) => {
		const result = await intent(...args);
		accepted.resolve();
		await release.promise;
		return result;
	});
	return { writes, accepted: accepted.promise, release: release.resolve };
}

function failSettingsReads(tui: TuiModeFixture) {
	const { client } = tui.store;
	const query = client.query.bind(client);
	return vi
		.spyOn(client, "query")
		.mockImplementation(((...args: Parameters<typeof query>) =>
			args[0] === "settings" ? Promise.reject(new Error("cannot read")) : query(...args)) as typeof client.query);
}

/** Hold the actual settings replies (including the status catalog refresh) until the test releases them. */
function deferReadback(tui: TuiModeFixture) {
	const { client } = tui.store;
	const query = client.query.bind(client);
	const received = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const spy = vi.spyOn(client, "query").mockImplementation((async (...args: Parameters<typeof query>) => {
		const result = await query(...args);
		if (args[0] === "settings") {
			received.resolve();
			await release.promise;
		}
		return result;
	}) as typeof client.query);
	return {
		async held() {
			await received.promise;
			await renderedScreen(tui);
			spy.mockRestore();
		},
		release: release.resolve,
	};
}

const projectBlock: Settings = { images: { blockImages: false } };
const profiled = (settings: Settings): Settings => ({ defaultProfile: "work", profiles: { work: settings } });

const ANTHROPIC = "Anthropic extra usage";
const CONTEXT = "Context usage";
const projectWarnings = { anthropicExtraUsage: true, contextTokens: 425_123 };
const singleEdits: { label: string; initial?: WarningSettings; sibling: string }[] = [
	{ label: CONTEXT, initial: { anthropicExtraUsage: false }, sibling: "false" },
	{ label: CONTEXT, initial: { anthropicExtraUsage: true }, sibling: "true" },
	{ label: CONTEXT, sibling: "true" },
	{ label: ANTHROPIC, initial: { contextTokens: 0 }, sibling: "off" },
	{ label: ANTHROPIC, sibling: "350k" },
];

function outsideSettings(harness: TuiHarness, profile?: string) {
	const cwd = join(harness.tempDir, "outside");
	mkdirSync(cwd, { recursive: true });
	return SettingsManager.create(cwd, harness.tempDir, { profile });
}

describe.each(["regular", "fullscreen"] as const)("#1930 warning edits in %s mode", (mode) => {
	describe.each(["global", "profile"])("editing the %s destination", (scope) => {
		const profile = scope === "profile" ? "work" : undefined;

		async function warningsSelector(initial?: WarningSettings, override = false, root?: WarningSettings) {
			const project = override ? { warnings: projectWarnings } : undefined;
			const settings = profile ? profiled(project ?? {}) : project;
			const global = profile ? { warnings: root, profiles: { work: { warnings: initial } } } : { warnings: initial };
			const { harness, tui, client, saved, press, open } = await start(mode, settings, global);
			const destination = () => (profile ? saved().profiles?.work : saved())?.warnings;
			const show = async () => {
				await open("Warnings");
			};
			const reopen = async (anthropic: string, context: string) => {
				press(ESC);
				await show();
				await row(tui, ANTHROPIC, anthropic);
				press(DOWN);
				await row(tui, CONTEXT, context);
			};
			await show();
			return { harness, tui, client, saved, press, destination, reopen, settings };
		}

		it.each(singleEdits)("changes only $label with $initial saved", async ({ label, initial, sibling }) => {
			const { tui, client, press, destination, reopen } = await warningsSelector(initial);
			const context = label === CONTEXT;
			if (context) {
				press(DOWN);
				stepChoice(press);
			} else {
				press(ENTER);
			}
			const screen = await row(tui, label, context ? "500k" : "false");
			expect(screen).not.toContain("does not apply here");
			expect(destination()).toStrictEqual(
				context ? { ...initial, contextTokens: 500_000 } : { ...initial, anthropicExtraUsage: false },
			);
			expect((await client.query("settings")).warnings).toEqual(destination());
			await reopen(context ? sibling : "false", context ? "500k" : sibling);
		});

		it.each(singleEdits)(
			"keeps project overrides out of $label edits with $initial saved",
			async ({ label, initial }) => {
				const root = { anthropicExtraUsage: true, contextTokens: 250_000 };
				const { harness, tui, client, press, saved, destination, reopen, settings } = await warningsSelector(
					initial,
					true,
					root,
				);
				const { modelRegistry } = harness.startup.session;
				modelRegistry.authStorage.set("anthropic", {
					type: "oauth",
					access: "test",
					refresh: "test",
					expires: Date.now() + 86_400_000,
				});
				const subscriptionWarning = (settingsManager: SettingsManager) =>
					usesAnthropicSubscription({ settingsManager, modelRegistry }, getModels("anthropic")[0]);
				const enabled = initial?.anthropicExtraUsage !== false;
				expect(await subscriptionWarning(outsideSettings(harness, profile))).toBe(enabled);

				const context = label === CONTEXT;
				if (context) {
					press(DOWN);
					stepChoice(press);
				} else {
					press(ENTER);
				}
				await row(
					tui,
					label,
					context ? "425123" : "true",
					context ? "saved 500k" : "saved false",
					"does not apply here",
				);
				const expected = context
					? { ...initial, contextTokens: 500_000 }
					: { ...initial, anthropicExtraUsage: false };
				expect(destination()).toStrictEqual(expected);
				if (profile) expect(saved().warnings).toEqual(root);
				expect(readFileSync(join(harness.startup.cwd, ".volt", "settings.json"), "utf8")).toBe(
					JSON.stringify(settings),
				);
				expect((await client.query("settings")).warnings).toEqual(projectWarnings);
				press(DOWN);
				await row(tui, context ? ANTHROPIC : CONTEXT, context ? "true" : "425123");
				await reopen("true", "425123");

				const outside = outsideSettings(harness, profile);
				expect(outside.getWarnings()).toEqual(profile ? { ...root, ...expected } : expected);
				expect(await subscriptionWarning(outside)).toBe(context && enabled);
			},
		);

		it.each([
			{ tokens: 425_123, shown: "425123", next: 500_000, retry: false },
			{ tokens: 500_000, shown: "500k", next: 750_000, retry: false },
			{ tokens: 425_123, shown: "425123", next: 500_000, retry: true },
		])("cycles from another client's $tokens threshold (retry: $retry)", async ({ tokens, shown, next, retry }) => {
			const { harness, tui, client, press, destination, reopen } = await warningsSelector({
				anthropicExtraUsage: true,
				contextTokens: 350_000,
			});
			await row(tui, ANTHROPIC, "true", "350k");
			const other = await harness.connect();
			await other.intent("set_settings", { warnings: { contextTokens: tokens } });
			// The host still replaces the whole object, even when one field is omitted.
			expect(destination()).toStrictEqual({ contextTokens: tokens });
			const writes = vi.spyOn(client, "intent");
			press(ENTER);
			await row(tui, ANTHROPIC, "false");
			const first = { contextTokens: tokens, anthropicExtraUsage: false };
			expect(writes).toHaveBeenLastCalledWith("set_settings", { warnings: first });
			expect(destination()).toEqual(first);
			press(DOWN);
			await row(tui, CONTEXT, shown);
			const warnings = { contextTokens: next, anthropicExtraUsage: false };
			if (retry) {
				writes.mockRejectedValueOnce(new Error("refused threshold"));
				stepChoice(press);
				await row(tui, CONTEXT, shown, "refused threshold");
				expect(writes).toHaveBeenLastCalledWith("set_settings", { warnings });
				expect(destination()).toEqual(first);
			}
			stepChoice(press);
			const value = `${next / 1000}k`;
			await row(tui, CONTEXT, value);
			expect(writes).toHaveBeenLastCalledWith("set_settings", { warnings });
			expect(destination()).toEqual(warnings);
			await reopen("false", value);
		});

		it("cycles Anthropic from another client's saved false after a Context edit", async () => {
			const { harness, tui, client, press, destination, reopen } = await warningsSelector();
			await row(tui, ANTHROPIC, "true");
			const other = await harness.connect();
			await other.intent("set_settings", { warnings: { anthropicExtraUsage: false } });
			const writes = vi.spyOn(client, "intent");
			press(DOWN);
			stepChoice(press);
			await row(tui, CONTEXT, "500k");
			const warnings = { contextTokens: 500_000, anthropicExtraUsage: false };
			expect(writes).toHaveBeenLastCalledWith("set_settings", { warnings });
			expect(destination()).toEqual(warnings);
			press(DOWN);
			await row(tui, ANTHROPIC, "false");
			press(ENTER);
			await row(tui, ANTHROPIC, "true");
			expect(writes).toHaveBeenLastCalledWith("set_settings", {
				warnings: { ...warnings, anthropicExtraUsage: true },
			});
			expect(destination()).toEqual({ ...warnings, anthropicExtraUsage: true });
			await reopen("true", "500k");
		});

		it("preserves an opt-out saved in the in-process host's store, not the terminal's", async () => {
			const storage = new InMemorySettingsStorage();
			const host = SettingsManager.fromStorage(storage, { profile });
			// Only the host uses the injected store. The terminal still reads its own settings file.
			vi.spyOn(SettingsManager, "create").mockReturnValueOnce(host);
			const { tui, client, press, saved, reopen } = await warningsSelector();
			await row(tui, ANTHROPIC, "true", "350k");
			const local = saved();
			const other = SettingsManager.fromStorage(storage, { profile });
			other.setWarnings({ anthropicExtraUsage: false });
			await other.flush();

			const writes = vi.spyOn(client, "intent");
			press(DOWN);
			stepChoice(press);
			await row(tui, CONTEXT, "500k");
			const warnings = { anthropicExtraUsage: false, contextTokens: 500_000 };
			expect(writes).toHaveBeenCalledWith("set_settings", { warnings });
			const raw = SettingsManager.fromStorage(storage).getGlobalSettings();
			expect((profile ? raw.profiles?.work : raw)?.warnings).toStrictEqual(warnings);
			expect(saved()).toStrictEqual(local);
			await reopen("false", "500k");
		});

		it("reads the destination when a queued warning write runs", async () => {
			const { harness, tui, press, destination } = await warningsSelector();
			const other = await harness.connect();
			const first = deferAcknowledgement(tui);
			press(ENTER);
			await first.accepted;
			press(DOWN);
			stepChoice(press);
			await waitForScreen(tui, "Checking Context usage");
			expect(first.writes).toHaveBeenCalledTimes(1);
			await other.intent("set_settings", { warnings: { anthropicExtraUsage: true } });
			first.release();
			await row(tui, CONTEXT, "500k");
			const warnings = { anthropicExtraUsage: true, contextTokens: 500_000 };
			expect(first.writes).toHaveBeenLastCalledWith("set_settings", { warnings });
			expect(destination()).toEqual(warnings);
		});

		it("retains the last verified custom threshold and choices when readback fails", async () => {
			const { harness, tui, press, destination } = await warningsSelector();
			const other = await harness.connect();
			await other.intent("set_settings", { warnings: { contextTokens: 575_123 } });
			press(ENTER);
			await row(tui, ANTHROPIC, "false", "575123");
			const readback = failSettingsReads(tui);
			press(ENTER);
			await row(tui, ANTHROPIC, "unverified", "Could not verify");
			readback.mockRestore();
			press(DOWN);
			await row(tui, CONTEXT, "unverified");
			stepChoice(press);
			await row(tui, CONTEXT, "750k");
			expect(destination()).toEqual({ anthropicExtraUsage: true, contextTokens: 750_000 });
		});

		it("sends no intent for an unreadable destination and retries after repair", async () => {
			const { harness, tui, client, press, destination } = await warningsSelector({ contextTokens: 0 });
			const file = join(harness.tempDir, "settings.json");
			const original = readFileSync(file);
			const malformed = '{"warnings":';
			writeFileSync(file, malformed);
			const writes = vi.spyOn(client, "intent");
			press(ENTER);
			await waitForScreen(tui, "Could not save");
			expect(writes).not.toHaveBeenCalledWith("set_settings", expect.anything());
			expect(readFileSync(file, "utf8")).toBe(malformed);
			expect(harness.startup.session.settingsManager.getLoadError("global")).toBeNull();
			await row(tui, ANTHROPIC, "true");
			writeFileSync(file, original);
			press(ENTER);
			await row(tui, ANTHROPIC, "false");
			expect(destination()).toEqual({ contextTokens: 0, anthropicExtraUsage: false });
		});
	});

	it("does not send a queued global edit to a newly active profile on a separate host", async () => {
		const work = { editorPaddingX: 2, warnings: { contextTokens: 0 } };
		const { harness, tui, access, saved, press, open } = await start(
			mode,
			undefined,
			{ profiles: { work } },
			{ separateHost: true },
		);
		await open("Warnings");
		const first = deferAcknowledgement(tui);
		press(ENTER);
		await first.accepted;
		press(DOWN);
		stepChoice(press);
		await waitForScreen(tui, "Checking Context usage");
		press(ESC);
		const other = await harness.connect();
		await other.intent("set_profile", { name: "work" });
		await vi.waitFor(() => expect(access.defaultEditor.getPaddingX()).toBe(work.editorPaddingX));
		first.release();
		await open("Warnings");
		expect(first.writes).toHaveBeenCalledTimes(1);
		expect(saved().warnings).toStrictEqual({ anthropicExtraUsage: false });
		expect(saved().profiles?.work?.warnings).toStrictEqual(work.warnings);
		await row(tui, ANTHROPIC, "false", "off");
	});

	it("keeps the global destination when another terminal remembers a profile before the edit", async () => {
		const { harness, tui, client, saved, press, open } = await start(mode, undefined, { profiles: { work: {} } });
		await open("Warnings");
		await row(tui, ANTHROPIC, "true", "350k");
		const other = outsideSettings(harness);
		other.setWarnings({ anthropicExtraUsage: false });
		other.setActiveProfile("work");
		other.rememberActiveProfile();
		await other.flush();
		expect(saved().defaultProfile).toBe("work");
		expect((await client.query("settings")).profile).toBe("");
		press(DOWN);
		stepChoice(press);
		await row(tui, CONTEXT, "500k");
		expect((await client.query("settings")).profile).toBe("");
		expect(saved().warnings).toStrictEqual({ anthropicExtraUsage: false, contextTokens: 500_000 });
		expect(saved().defaultProfile).toBe("work");
		expect(saved().profiles?.work).toEqual({});
	});

	it.each([CONTEXT, ANTHROPIC])("keeps the sibling inherited after editing %s in a profile", async (label) => {
		const context = label === CONTEXT;
		const initial = context ? { anthropicExtraUsage: false } : { contextTokens: 0 };
		const { harness, tui, client, saved, press, open } = await start(
			mode,
			{ defaultProfile: "work" },
			{ warnings: initial, profiles: { work: {} } },
		);
		await open("Warnings");
		await row(tui, ANTHROPIC, context ? "false" : "true", context ? "350k" : "off");
		if (context) {
			press(DOWN);
			stepChoice(press);
		} else {
			press(ENTER);
		}
		await row(tui, label, context ? "500k" : "false");
		const edited = context ? { contextTokens: 500_000 } : { anthropicExtraUsage: false };
		expect(saved().profiles?.work?.warnings).toStrictEqual(edited);
		expect(saved().warnings).toEqual(initial);
		press(ESC);
		const other = outsideSettings(harness);
		const changed = context ? { anthropicExtraUsage: true } : { contextTokens: 425_123 };
		other.setWarnings(changed);
		await other.flush();
		await harness.startup.session.settingsManager.reload();
		await open("Warnings");
		await row(tui, ANTHROPIC, context ? "true" : "false");
		press(DOWN);
		await row(tui, CONTEXT, context ? "500k" : "425123");
		expect((await client.query("settings")).warnings).toEqual({ ...edited, ...changed });
		expect(saved().profiles?.work?.warnings).toStrictEqual(edited);
	});
});

describe.each(["regular", "fullscreen"] as const)("#1905 effective settings in %s mode", (mode) => {
	it.each([
		{ source: "project", project: projectBlock },
		{ source: "project profile", project: profiled(projectBlock) },
		{ source: "no override", project: undefined },
	])("Block images reports what the provider receives: $source", async ({ project }) => {
		const { harness, tui, client, saved, press, open } = await start(mode, project);
		const preference = () => (project?.defaultProfile ? saved().profiles?.work : saved());
		const send = async (blocked: boolean) => {
			const seen: string[][] = [];
			harness.faux.setResponses([
				(context) => {
					const user = context.messages.findLast((message) => message.role === "user");
					if (user)
						seen.push(
							typeof user.content === "string"
								? []
								: user.content.flatMap((part) => (part.type === "image" ? [part.data] : [])),
						);
					return fauxAssistantMessage("done");
				},
			]);
			await client.promptAndWait("Look at the picture", { images: [PNG] });
			expect(seen).toEqual([blocked ? [] : [PNG.data]]);
		};
		expect((await client.query("conversation_info")).projectTrusted).toBe(true);
		await open(BLOCK);
		await row(tui, BLOCK, "false");
		press(ENTER);
		if (project) {
			await row(tui, BLOCK, "false", "saved true", "does not apply here", WARNING);
			expect(readFileSync(join(harness.startup.cwd, ".volt", "settings.json"), "utf8")).toBe(
				JSON.stringify(project),
			);
		} else {
			expect(await row(tui, BLOCK, "true")).not.toContain(WARNING);
		}
		expect((await client.query("settings")).blockImages).toBe(!project);
		expect(preference()?.images?.blockImages).toBe(true);
		press(ESC);
		if (project) await waitForScreen(tui, WARNING);
		await send(!project);
		if (!project) {
			await open(BLOCK);
			await row(tui, BLOCK, "true");
			press(ENTER);
			await row(tui, BLOCK, "false");
			expect((await client.query("settings")).blockImages).toBe(false);
			expect(preference()?.images?.blockImages).toBe(false);
			press(ESC);
			await send(false);
		}
	});

	it.each(["none", "another setting", "failed"])("warns after immediate Escape (reopen: %s)", async (reopen) => {
		const { tui, client, press, open } = await start(mode, projectBlock);
		await open(BLOCK);
		const pending = deferReadback(tui);
		press(ENTER);
		press(ESC);
		await pending.held();
		expect(tui.screen()).not.toContain(WARNING);
		if (reopen === "another setting") await open("Transport");
		if (reopen === "failed") {
			vi.spyOn(client, "query").mockRejectedValueOnce(new Error("cannot reopen"));
			await tui.submit("/settings");
			await waitForScreen(tui, "cannot reopen");
		}
		pending.release();
		if (reopen === "another setting") {
			expect(await row(tui, "Transport", "auto", "> Transport")).not.toContain(WARNING);
			press(ESC);
		}
		await waitForScreen(tui, "Block images: saved true", WARNING);
	});

	it("keeps a compaction refusal in the conversation after reopening settings", async () => {
		const { harness, tui, press, open } = await start(mode, { compaction: { enabled: false } });
		const reason = harness.startup.session.settingsManager.getCompactionWriteDisabledReason("enabled", "faux/faux-1");
		expect(reason).toContain("project settings override");
		await open("Auto-compact");
		const pending = deferReadback(tui);
		press(ENTER);
		press(ESC);
		await pending.held();
		await open("Auto-compact");
		pending.release();
		expect(await row(tui, "Auto-compact", "false")).not.toContain(reason);
		press(ESC);
		await waitForScreen(tui, reason!);
	});

	it("suppresses an old warning only when a newer edit supersedes it after reopening", async () => {
		const { tui, client, saved, press, open } = await start(mode, projectBlock);
		await open(BLOCK);
		const first = deferReadback(tui);
		press(ENTER);
		press(ESC);
		await first.held();
		expect(saved().images?.blockImages).toBe(true);
		await open(BLOCK);
		vi.spyOn(client, "intent").mockRejectedValueOnce(new Error("second write refused"));
		press(ENTER);
		await row(tui, BLOCK, "false", "second write refused");
		first.release();
		expect(await row(tui, BLOCK, "false", "second write refused")).not.toContain(WARNING);
		press(ESC);
		expect(await waitForScreen(tui, "second write refused")).not.toContain(WARNING);
	});

	it.each([false, true])("ignores superseded readbacks (reopen: %s)", async (reopen) => {
		const { tui, saved, press, open } = await start(mode);
		await open(BLOCK);
		const first = deferReadback(tui);
		press(ENTER);
		await first.held();
		expect(tui.screen()).toMatch(/› Block images +○ Off/);
		expect(saved().images?.blockImages).toBe(true);
		if (reopen) {
			press(ESC);
			await open(BLOCK);
			await row(tui, BLOCK, "true");
		}
		const second = deferReadback(tui);
		press(ENTER);
		await second.held();
		second.release();
		await row(tui, BLOCK, "false");
		first.release();
		expect(await row(tui, BLOCK, "false")).not.toContain("saved true");
		expect(saved().images?.blockImages).toBe(false);
		press(ESC);
		expect(await renderedScreen(tui)).not.toContain(WARNING);
	});

	it("retries from the last saved choice after a refusal during readback", async () => {
		const { tui, client, saved, press, open } = await start(mode, projectBlock);
		await open(BLOCK);
		const first = deferReadback(tui);
		press(ENTER);
		await first.held();
		expect(saved().images?.blockImages).toBe(true);
		vi.spyOn(client, "intent").mockRejectedValueOnce(new Error("refused undo"));
		press(ENTER);
		await row(tui, BLOCK, "false", "refused undo");
		first.release();
		expect(await row(tui, BLOCK, "false", "refused undo")).not.toContain(WARNING);
		press(ENTER);
		await row(tui, BLOCK, "false");
		expect(saved().images?.blockImages).toBe(false);
		press(ESC);
		expect(await waitForScreen(tui, "refused undo")).not.toContain(WARNING);
	});

	it("retries a refused undo even when the first write is acknowledged late", async () => {
		const { tui, saved, press, open } = await start(mode, projectBlock);
		await open(BLOCK);
		const first = deferAcknowledgement(tui);
		first.writes.mockRejectedValueOnce(new Error("refused undo"));
		press(ENTER);
		await first.accepted;
		expect(saved().images?.blockImages).toBe(true);
		press(ENTER);
		await row(tui, BLOCK, "false", "refused undo");
		first.release();
		expect(await row(tui, BLOCK, "false", "refused undo")).not.toContain(WARNING);
		press(ENTER);
		expect(await row(tui, BLOCK, "false")).not.toContain(WARNING);
		expect(saved().images?.blockImages).toBe(false);
	});

	it("keeps other edits and submenu navigation independent of a delayed response", async () => {
		const { tui, saved, press, open } = await start(mode, projectBlock);
		await open(BLOCK);
		const pending = deferReadback(tui);
		press(ENTER);
		await pending.held();
		for (const _ of BLOCK) press("\x7f");
		press("Warnings");
		press(DOWN);
		stepChoice(press);
		await row(tui, "Context usage", "500k");
		pending.release();
		await row(tui, "Context usage", "500k");
		expect(saved().warnings?.contextTokens).toBe(500_000);
		press(ESC);
		await waitForScreen(tui, WARNING);
	});

	it("cycles and undoes overridden choices without resetting the filter or selected row", async () => {
		const { tui, press, saved, open } = await start(mode, { ...projectBlock, transport: "auto" });
		expect(await open("images")).not.toContain("› Block images");
		for (let moves = 0; moves < 3 && !tui.screen().includes("› Block images"); moves++) {
			press(DOWN);
			await renderedScreen(tui);
		}
		await row(tui, BLOCK, "false");
		press(ENTER);
		await row(tui, BLOCK, "false", "> images", WARNING);
		expect(saved().images?.blockImages).toBe(true);
		press(ENTER);
		expect(await row(tui, BLOCK, "false", "> images")).not.toContain(WARNING);
		expect(saved().images?.blockImages).toBe(false);
		press(ESC);
		await open("Transport");
		for (const transport of ["sse", "websocket", "websocket-cached", "auto"]) {
			stepChoice(press);
			const screen = await row(tui, "Transport", "auto", "> Transport");
			expect(screen.includes("does not apply here")).toBe(transport !== "auto");
			expect(saved().transport).toBe(transport);
		}
	});

	it.each([
		{
			label: "Auto-resize images",
			project: { images: { autoResize: true } },
			query: { imageAutoResize: true },
			effective: "true",
			requested: "false",
			written: { images: { autoResize: false } },
		},
		{
			label: "Personality",
			project: profiled({ personality: "default" }),
			query: { personality: "default" },
			effective: "default",
			requested: "pragmatic",
			written: { profiles: { work: { personality: "pragmatic" } } },
		},
		{
			label: "Review model",
			project: { reviewModel: "faux/faux-1" },
			query: { reviewModel: "faux/faux-1" },
			effective: "faux/faux-1",
			requested: "faux/faux-2",
			written: { reviewModel: "faux/faux-2" },
		},
		{
			label: "HTTP idle timeout",
			project: { httpIdleTimeoutMs: 45_000 },
			query: { httpIdleTimeoutMs: 45_000 },
			effective: "45 sec",
			requested: "30 sec",
			written: { httpIdleTimeoutMs: 30_000 },
		},
		{
			label: "Transport",
			project: { transport: "auto" },
			query: { transport: "auto" },
			effective: "auto",
			requested: "sse",
			written: { transport: "sse" },
		},
		{
			label: "Prompt cache keepalive",
			project: { promptCache: { keepAlive: false } },
			query: { promptCacheKeepAlive: "off" },
			effective: "off",
			requested: "while working",
			written: { promptCache: { keepAlive: true, keepAliveIdleMinutes: 0 } },
		},
		{
			label: "Install telemetry",
			project: { enableInstallTelemetry: true },
			query: { enableInstallTelemetry: true },
			effective: "true",
			requested: "false",
			written: { enableInstallTelemetry: false },
		},
	] as const)(
		"reports the effective setting: $label",
		async ({ label, project, query, effective, requested, written }) => {
			const { tui, client, open, press, saved } = await start(mode, project);
			await open(label);
			await row(tui, label, effective);
			press(ENTER);
			if (!TOGGLE_LABELS.has(label)) await choose(tui, requested);
			await row(tui, label, effective, `> ${label}`, `saved ${requested}`, "does not apply here");
			expect(await client.query("settings")).toMatchObject(query);
			expect(saved()).toMatchObject(written);
			press(ESC);
			expect(await waitForScreen(tui, `saved ${requested}`)).not.toContain(`${label}: ${requested}`);
			await open(label);
			await row(tui, label, effective);
		},
	);

	it("reports the effective setting for each Warnings row without losing earlier choices", async () => {
		const warnings = { contextTokens: 425_123, anthropicExtraUsage: true };
		const { tui, client, open, press, saved } = await start(mode, profiled({ warnings }));
		await open("Warnings");
		press(ENTER);
		await row(tui, "Anthropic extra usage", "true", "saved false", "does not apply here");
		press(DOWN);
		stepChoice(press);
		await row(tui, "Context usage", "425123", "saved 500k", "does not apply here");
		expect((await client.query("settings")).warnings).toEqual(warnings);
		expect(saved().profiles?.work?.warnings).toEqual({ contextTokens: 500_000, anthropicExtraUsage: false });
		stepChoice(press);
		await row(tui, "Context usage", "425123", "saved 750k");
		expect(saved().profiles?.work?.warnings).toEqual({ contextTokens: 750_000, anthropicExtraUsage: false });
		press(DOWN);
		await row(tui, "Anthropic extra usage", "true", "saved false");
		press(ENTER);
		await row(tui, "Anthropic extra usage", "true");
		expect(saved().profiles?.work?.warnings).toEqual({ contextTokens: 750_000, anthropicExtraUsage: true });
		press(DOWN);
		await row(tui, "Context usage", "425123", "saved 750k");
		press(ESC);
		await open("Warnings");
		await row(tui, "Anthropic extra usage", "true");
		press(DOWN);
		await row(tui, "Context usage", "425123");
	});

	it.each(["Anthropic extra usage", "Context usage"])(
		"cycles the untouched Warnings row from its opening value after a failed readback of %s",
		async (first) => {
			const { tui, client, open, press, saved } = await start(mode);
			const contextFirst = first === "Context usage";
			const sibling = contextFirst ? "Anthropic extra usage" : "Context usage";
			await open("Warnings");
			if (contextFirst) press(DOWN);
			await row(tui, first, contextFirst ? "350k" : "true");
			const readback = failSettingsReads(tui);
			if (contextFirst) stepChoice(press);
			else press(ENTER);
			await row(tui, first, "unverified", "Could not verify", "cannot read");
			readback.mockRestore();
			press(DOWN);
			await row(tui, sibling, "unverified");
			if (contextFirst) press(ENTER);
			else stepChoice(press);
			await row(tui, sibling, contextFirst ? "false" : "500k");
			expect(saved().warnings).toEqual({ anthropicExtraUsage: false, contextTokens: 500_000 });
			expect((await client.query("settings")).warnings).toEqual(saved().warnings);
		},
	);

	it("reopens Warnings from the last queued write before editing the other field", async () => {
		const { tui, client, open, press, saved } = await start(mode);
		await open("Warnings");
		const first = deferAcknowledgement(tui);
		press(ENTER);
		await first.accepted;
		press(DOWN);
		stepChoice(press);
		press(ESC);
		const reopened = open("Warnings");
		await renderedScreen(tui);
		expect(saved().warnings).toEqual({ anthropicExtraUsage: false });
		first.release();
		await reopened;
		await row(tui, "Anthropic extra usage", "false", "Context usage");
		press(DOWN);
		await row(tui, "Context usage", "500k");
		press(DOWN);
		press(ENTER);
		await row(tui, "Anthropic extra usage", "true");
		expect(saved().warnings).toEqual({ anthropicExtraUsage: true, contextTokens: 500_000 });
		expect((await client.query("settings")).warnings).toEqual(saved().warnings);
	});

	it.each([false, true])("refreshes both Warnings rows after a storage failure (late readback: %s)", async (late) => {
		const { tui, client, open, press, saved } = await start(mode);
		await open("Warnings");
		vi.spyOn(FileSettingsStorage.prototype, "withLock").mockImplementationOnce(() => {
			throw new Error("warning storage failed");
		});
		const pending = late ? deferReadback(tui) : undefined;
		press(ENTER);
		if (pending) await pending.held();
		else await row(tui, "Anthropic extra usage", "false", "Could not save", "warning storage failed");
		expect((await client.query("settings")).warnings).toEqual({ anthropicExtraUsage: false });
		expect(saved().warnings).toBeUndefined();
		press(DOWN);
		stepChoice(press);
		await row(tui, "Context usage", "500k");
		expect((await client.query("settings")).warnings).toEqual({ contextTokens: 500_000 });
		expect(saved().warnings).toEqual({ contextTokens: 500_000 });
		pending?.release();
		press(DOWN);
		await row(tui, "Anthropic extra usage", "true", "Could not save", "warning storage failed", "500k");
		press(ENTER);
		await row(tui, "Anthropic extra usage", "false");
		expect(saved().warnings).toEqual({ anthropicExtraUsage: false, contextTokens: 500_000 });
	});

	it("does not resubmit a refused Warnings choice with the other field", async () => {
		const { tui, client, open, press, saved } = await start(mode);
		await open("Warnings");
		const first = Promise.withResolvers<never>();
		const writes = vi.spyOn(client, "intent").mockImplementationOnce(() => first.promise);
		press(ENTER);
		press(DOWN);
		stepChoice(press);
		await waitForScreen(tui, "Checking Context usage");
		expect(writes).toHaveBeenCalledTimes(1);
		first.reject(new Error("cannot change warning"));
		await row(tui, "Context usage", "500k");
		expect(saved().warnings).toEqual({ contextTokens: 500_000 });
		press(DOWN);
		await row(tui, "Anthropic extra usage", "true", "cannot change warning");
		press(DOWN);
		stepChoice(press);
		await row(tui, "Context usage", "750k");
		expect(saved().warnings).toEqual({ contextTokens: 750_000 });
		expect((await client.query("settings")).warnings).toEqual({ contextTokens: 750_000 });
		press(DOWN);
		await row(tui, "Anthropic extra usage", "true");
	});

	it.each(["Show images", "Image width"])("reports the effective setting in the transcript: %s", async (label) => {
		const { tui, open, press, saved, access } = await start(
			mode,
			{ terminal: { showImages: true, imageWidthCells: 60 } },
			{},
			{ withImage: true },
		);
		const show = label === "Show images";
		const value = () =>
			String(show ? access.settingsManager.getShowImages() : access.settingsManager.getImageWidthCells());
		await open(label);
		if (show) press(ENTER);
		else stepChoice(press);
		await row(tui, label, show ? "true" : "60", "does not apply here");
		expect(saved().terminal).toMatchObject(show ? { showImages: false } : { imageWidthCells: 80 });
		expect(value()).toBe(show ? "true" : "60");
		press(ESC);
		expect(access.chatContainer.render(130).images).toMatchObject([{ columns: 60 }]);
		await open(label);
		await row(tui, label, value());
	});

	it.each([true, false])("applies effective display preferences to live controls (override: %s)", async (override) => {
		const initial: Settings = {
			showHardwareCursor: false,
			terminal: { clearOnShrink: false },
			editorPaddingX: 1,
			autocompleteMaxVisible: 7,
			fullscreenScrollbar: "always",
		};
		const { access, tui, open, press, saved } = await start(
			mode,
			override ? initial : undefined,
			override ? {} : initial,
		);
		const { settingsManager: manager, defaultEditor: editor, chatContainer } = access;
		const controls = [
			{
				label: "Show hardware cursor",
				requested: true,
				setting: () => manager.getShowHardwareCursor(),
				live: () => tui.ui.getShowHardwareCursor(),
				saved: () => saved().showHardwareCursor,
			},
			{
				label: "Clear on shrink",
				requested: true,
				setting: () => manager.getClearOnShrink(),
				live: () => tui.ui.getClearOnShrink(),
				saved: () => saved().terminal?.clearOnShrink,
			},
			{
				label: "Editor padding",
				requested: 2,
				setting: () => manager.getEditorPaddingX(),
				live: () => editor.getPaddingX(),
				saved: () => saved().editorPaddingX,
			},
			{
				label: "Autocomplete max items",
				requested: 10,
				setting: () => manager.getAutocompleteMaxVisible(),
				live: () => editor.getAutocompleteMaxVisible(),
				saved: () => saved().autocompleteMaxVisible,
			},
			{
				label: "Fullscreen scrollbar",
				requested: "hidden",
				setting: () => manager.getFullscreenScrollbar(),
				live: () => chatContainer.list.scrollbar,
				saved: () => saved().fullscreenScrollbar,
			},
		];
		for (const control of controls) {
			const { label, requested, setting, live } = control;
			const expected = override ? setting() : requested;
			await open(label);
			if (TOGGLE_LABELS.has(label)) press(ENTER);
			else stepChoice(press);
			expect(live(), label).toBe(expected);
			const screen = await row(tui, label, String(expected));
			expect(screen.includes("does not apply here")).toBe(override);
			expect(control.saved(), label).toBe(requested);
			expect(setting(), label).toBe(expected);
			press(ESC);
			await open(label);
			await row(tui, label, String(live()));
			expect(live()).toBe(expected);
			press(ESC);
		}
	});

	it.each(["Auto-compact", "Compact at"])("Reports refused compaction edits: %s", async (label) => {
		const ref = "faux/faux-1";
		const { harness, tui, client, open, press, saved } = await start(mode, {
			compaction: { enabled: false, modelThresholds: { [ref]: 425_123 } },
		});
		const auto = label === "Auto-compact";
		const reason = harness.startup.session.settingsManager.getCompactionWriteDisabledReason(
			auto ? "enabled" : "modelThresholds",
			ref,
		);
		expect(reason).toContain("project settings override");
		const before = saved().compaction;
		await open(label);
		if (auto) press(ENTER);
		else stepChoice(press);
		await row(tui, label, auto ? "false" : "425123", "project settings override");
		expect(await client.query("settings")).toMatchObject({
			autoCompaction: false,
			compactionThresholdTokens: 425_123,
		});
		expect(saved().compaction).toEqual(before);
		press(ESC);
		await waitForScreen(tui, reason!);
	});

	it("Never confirms an unsuccessful edit: failed opening, readback and rejected writes", async () => {
		const { tui, client, open, press, saved } = await start(mode);
		const opening = failSettingsReads(tui);
		await tui.submit("/settings");
		expect(await waitForScreen(tui, "cannot read")).not.toContain("Type to search");
		opening.mockRestore();
		await open("Personality");
		const readback = failSettingsReads(tui);
		stepChoice(press);
		await row(tui, "Personality", "unverified", "Could not verify", "cannot read");
		expect(saved().personality).toBe("pragmatic");
		press(ESC);
		expect(await waitForScreen(tui, "Could not verify Personality")).not.toContain("Personality: pragmatic");
		readback.mockRestore();
		await open("Personality");
		const rejection = vi.spyOn(client, "intent").mockRejectedValue(new Error("write refused"));
		stepChoice(press);
		await row(tui, "Personality", "pragmatic", "Could not save", "write refused");
		expect(saved().personality).toBe("pragmatic");
		const both = failSettingsReads(tui);
		stepChoice(press);
		await row(tui, "Personality", "unverified", "write refused", "cannot read");
		press(ESC);
		const chat = await waitForScreen(tui, "write refused", "cannot read");
		expect(chat).not.toContain("Personality: simplified-technical");
		expect(chat).not.toContain("saved simplified-technical");
		both.mockRestore();
		rejection.mockRestore();
		await open("Personality");
		stepChoice(press);
		await row(tui, "Personality", "simplified-technical");
		press(ESC);
		await waitForScreen(tui, "Personality: simplified-technical");
	});

	it("restores the confirmed theme when the picker reopens before the save finishes", async () => {
		const { access, tui, open, press, saved } = await start(mode);
		await open("Theme");
		await row(tui, "Theme", "dark");
		const flush = access.settingsManager.flush.bind(access.settingsManager);
		const release = Promise.withResolvers<void>();
		vi.spyOn(access.settingsManager, "flush").mockImplementationOnce(async () => {
			await flush();
			await release.promise;
		});
		press(ENTER);
		await choose(tui, "light");
		press(ENTER);
		const reopened = await waitForScreen(tui, "Select color theme");
		press(DOWN);
		press(ESC);
		release.resolve();
		expect(getCurrentThemeName()).toBe("light");
		expect(reopened).toContain("→ light");
		await row(tui, "Theme", "light");
		expect(saved().theme).toBe("light");
	});

	it("Never confirms an unsuccessful edit: display flush failure and retry", async () => {
		const { access, tui, open, press, saved } = await start(mode);
		await open("Editor padding");
		vi.spyOn(access.settingsManager, "flush").mockRejectedValueOnce(new Error("disk full"));
		stepChoice(press);
		await row(tui, "Editor padding", String(access.defaultEditor.getPaddingX()), "Could not save", "disk full");
		stepChoice(press);
		expect(await row(tui, "Editor padding", "1")).not.toContain("disk full");
		expect(saved().editorPaddingX).toBe(1);
		press(ESC);
		expect(await waitForScreen(tui, "disk full")).not.toContain("saved 1");
	});
});
