/** /settings choices belong to the conversation, profile and model they opened on. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, type ImageContent } from "@hansjm10/volt-ai";
import type { TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import { terminalProfile } from "../../../src/core/protocol/profiles.ts";
import { serveConnection } from "../../../src/core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../../../src/core/protocol/transport/index.ts";
import type { Settings, SettingsManager } from "../../../src/core/settings-manager.ts";
import { getCurrentThemeName } from "../../../src/core/theme/runtime.ts";
import { watchConversationSettings } from "../../../src/daemon/worker/settings-watcher.ts";
import { ResumingConnector } from "../resuming-connector.ts";
import { createTuiHarness, renderedScreen, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const PADDING = "Editor padding";
const BLOCK = "Block images";
const THINKING = "Thinking level";
const PNG: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
};
const override = { profiles: { blocked: { images: { blockImages: true } } } };
const cleanups: Array<() => void | Promise<void>> = [];

const TOGGLE_LABELS = new Set(["Block images", "Hide thinking", "Anthropic extra usage"]);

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

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function gate() {
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(release.resolve);
	return {
		ready: ready.promise,
		release: release.resolve,
		async wait() {
			ready.resolve();
			await release.promise;
		},
	};
}

/** Delay a real query reply, or the whole set of replies triggered by an edit. */
function holdQuery(
	tui: TuiModeFixture,
	name: "resources" | "settings" | "models",
	mode: "first" | "all" | "fail" | "fail all" = "first",
) {
	const { client } = tui.store;
	const query = client.query.bind(client);
	const held = gate();
	const spy = vi.spyOn(client, "query").mockImplementation((async (...args: Parameters<typeof query>) => {
		if (args[0] !== name) return query(...args);
		if (mode === "first" || mode === "fail") spy.mockRestore();
		const reply = await query(...args);
		await held.wait();
		if (mode === "fail" || mode === "fail all") throw new Error("cannot check scope");
		return reply;
	}) as typeof client.query);
	return { ...held, stopHolding: () => spy.mockRestore() };
}

/** Let the host accept the edit before the other client changes the conversation. */
function holdAcknowledgement(tui: TuiModeFixture) {
	const { client } = tui.store;
	const intent = client.intent.bind(client);
	const held = gate();
	const writes = vi.spyOn(client, "intent").mockImplementationOnce(async (...args) => {
		const result = await intent(...args);
		await held.wait();
		return result;
	});
	return { ...held, writes };
}

async function start(
	tuiMode: TuiMode,
	profile: "unnamed" | "blocked" | "override" | "themes" | "extensions" | "watcher" | "no model" = "unnamed",
	resume = false,
) {
	const harness = await createTuiHarness({
		whenUnattached: "keep",
		modelFromLog: profile === "no model",
		globalSettings: {
			quietStartup: true,
			theme: "dark",
			lsp: { enabled: false },
			editorPaddingX: 0,
			defaultThinkingLevel: "medium",
			...(profile === "unnamed" || profile === "no model" ? {} : { defaultProfile: "blocked" }),
			// The recording extension supplies the only available provider.
			...(profile === "no model" ? { extensions: { "test-extension": { enabled: false } } } : {}),
			profiles: {
				blocked: { editorPaddingX: 0, images: { blockImages: true } },
				open: {
					editorPaddingX: 3,
					images: { blockImages: false },
					hideThinkingBlock: true,
					theme: "light",
					...(profile === "extensions" ? { extensions: { "second-extension": { enabled: false } } } : {}),
				},
			},
		},
		models: [
			{ id: "think", reasoning: true, input: ["text", "image"] },
			{ id: "plain", reasoning: false },
		],
		extensions:
			profile === "extensions"
				? [
						{
							manifest: { id: "second-extension", displayName: "second-extension", permissions: [] },
							factory: () => {},
						},
					]
				: [],
		extension(volt) {
			if (profile !== "themes" && profile !== "extensions") return;
			volt.on("resources_discover", ({ cwd, reason }) => {
				if (reason !== "reload") return;
				const file = join(cwd, "new-theme.json");
				const source = join(import.meta.dirname, "..", "..", "..", "src", "core", "theme", "light.json");
				writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(source, "utf8")), name: "new-theme" }));
				return { themePaths: [file] };
			});
		},
		beforeCreate(manager) {
			if (profile !== "override") return;
			const directory = join(manager.getCwd(), ".volt");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "settings.json"), JSON.stringify(override));
		},
	});
	cleanups.push(() => harness.cleanup());
	const connector = new ResumingConnector(harness.connector, { keepsOpen: true });
	const connections = vi.spyOn(harness.connector, "open");
	if (profile === "watcher") {
		// Route the worker's actual notification over the same connection as the selector.
		connections.mockImplementationOnce(async () => {
			const { server, client } = createLoopbackRpcTransportPair();
			const connection = serveConnection(server, terminalProfile, {
				host: harness.host,
				conversation: harness.startup,
			});
			cleanups.push(
				watchConversationSettings(
					harness.startup,
					(name) => connection.changed(name),
					() => true,
				),
			);
			return { transport: client, sessionId: harness.startup.id, notices: [] };
		});
	}
	const tui = await harness.startMode({ tuiMode, columns: 140, rows: 40, ...(resume ? { connector } : {}) });
	const { client } = tui.store;
	const other = await createLoopbackClient(harness.host, harness.startup, { anchor: false });
	cleanups.push(() => other.stop());
	const access = tui.mode as unknown as {
		settingsManager: SettingsManager;
		defaultEditor: { getPaddingX(): number; getText(): string };
	};
	const saved = (): Settings => JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8"));
	const press = (key: string) => tui.terminal.sendInput(key);
	const row = async (label: string, value: string, ...feedback: string[]) => {
		let screen = "";
		await vi.waitFor(async () => {
			screen = await renderedScreen(tui);
			expect(screen.replace(/ +/g, " ")).toContain(`› ${label} ${formatExpectedBadge(label, value)}`);
			expect(screen).not.toContain("Checking ");
			for (const text of feedback) expect(screen).toContain(text);
		});
		return screen;
	};
	const open = async (label: string, value: string) => {
		await tui.submit("/settings");
		for (const letter of label) press(letter);
		const shownLabel = label === "Warnings" ? "Anthropic extra usage" : label;
		const shownValue = label === "Warnings" && value === "configure" ? "true" : value;
		await row(shownLabel, shownValue, `> ${label}`);
		return tui.ui.getFocusedComponent()!;
	};
	const highlightHigh = async () => {
		const picker = await open(THINKING, "medium");
		press(ENTER);
		press(DOWN);
		await waitForScreen(tui, "Thinking Level", "→ high");
		return picker;
	};
	const switchModel = async (modelId = "plain") => {
		await other.intent("set_model", { provider: harness.faux.getModel().provider, modelId });
		await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe(modelId));
	};
	const switchProfile = async () => {
		const result = await other.intent("set_profile", { name: "open" });
		expect(result.result).toEqual({ profile: "open", created: false, warnings: [] });
		expect(other.state.model?.modelId).toBe("think");
	};
	const holdMove = async () => {
		const target = await harness.storeSession();
		const held = gate();
		connector.reopen = held.wait();
		const moving = tui.resume(target);
		await vi.waitFor(() => expect(tui.store.moving).toBe(target.sessionId));
		return async () => {
			held.release();
			expect(await moving).toEqual({ cancelled: false, sessionId: target.sessionId });
			await waitForScreen(tui, "Resumed session");
		};
	};
	const holdSnapshot = async () => {
		const opened = connections.mock.settledResults[0];
		if (opened?.type !== "fulfilled") throw new Error("Missing TUI transport");
		const { transport } = opened.value;
		const send = transport.write.bind(transport);
		const snapshot = gate();
		vi.spyOn(transport, "write").mockImplementation(async (frame) => {
			if ("type" in frame && frame.type === "subscribe") await snapshot.wait();
			await send(frame);
		});
		await other.intent("reload");
		await snapshot.ready;
		expect(tui.store.state.model).toBeNull();
		return snapshot.release;
	};
	// set_profile has activated the profile, but the reload has not notified the TUI yet.
	const beforeReload = async () => {
		const { session } = harness.startup;
		const reload = session.reload.bind(session);
		const held = gate();
		vi.spyOn(session, "reload").mockImplementationOnce(async (...args) => {
			await held.wait();
			return reload(...args);
		});
		const switching = switchProfile();
		const finish = async () => {
			held.release();
			await switching;
			await vi.waitFor(() => expect(access.defaultEditor.getPaddingX()).toBe(3));
		};
		cleanups.push(() => {
			held.release();
			return switching;
		});
		await held.ready;
		expect((await client.query("settings")).profile).toBe("open");
		if (profile === "extensions") await waitForScreen(tui, "ASK VOLT");
		else expect(access.defaultEditor.getPaddingX()).toBe(0);
		return finish;
	};
	return {
		harness,
		tui,
		client,
		connector,
		holdMove,
		holdSnapshot,
		other,
		access,
		press,
		row,
		open,
		saved,
		switchProfile,
		beforeReload,
		highlightHigh,
		switchModel,
	};
}

async function dismissed(tui: TuiModeFixture) {
	const screen = await renderedScreen(tui);
	expect(screen).toContain("ASK VOLT");
	expect(screen).not.toMatch(/Type to search|Checking |› Block images +● On|Thinking Level/);
	return screen;
}

describe.each(["regular", "fullscreen"] as const)("#1914 settings lifetime in %s mode", (mode) => {
	it.each([
		[PADDING, "0"],
		[BLOCK, "true"],
		["Warnings", "configure"],
		["Theme", "dark"],
	])("retires %s before the resources reply", async (label, value) => {
		const { tui, access, client, open, press, saved, switchProfile } = await start(
			mode,
			label === PADDING ? "unnamed" : "blocked",
		);
		const control = await open(label, value);
		if (label === "Warnings") {
			await waitForScreen(tui, "Anthropic extra usage");
		} else if (label === "Theme") {
			press(ENTER);
			press(DOWN);
			await waitForScreen(tui, "Select color theme");
			expect(getCurrentThemeName()).not.toBe("dark");
		}
		const writes = vi.spyOn(client, "intent");
		const resources = holdQuery(tui, "resources");
		await switchProfile();
		await resources.ready;
		await dismissed(tui);
		press(ENTER);
		control.handleInput?.(DOWN);
		control.handleInput?.(ENTER);
		await access.settingsManager.flush();
		expect(writes).not.toHaveBeenCalled();
		expect(saved()).toMatchObject({
			editorPaddingX: 0,
			profiles: { blocked: { editorPaddingX: 0 }, open: { editorPaddingX: 3 } },
		});
		expect(getCurrentThemeName()).toBe("dark");
		resources.release();
		await vi.waitFor(() => expect(access.defaultEditor.getPaddingX()).toBe(3));
		expect(access.settingsManager.getActiveProfile()).toBe("open");
		await open(PADDING, "3");
	});

	it("can reopen after a settings-only change to the default profile", async () => {
		const { harness, tui, open, saved, client } = await start(mode, "watcher");
		await open(BLOCK, "true");
		const changes: string[] = [];
		cleanups.push(
			client.onChange((change) => {
				if (change?.type === "changed") changes.push(change.catalog);
			}),
		);
		writeFileSync(join(harness.tempDir, "settings.json"), JSON.stringify({ ...saved(), defaultProfile: "open" }));
		await waitForScreen(tui, "ASK VOLT");
		expect(await client.query("settings")).toMatchObject({ profile: "open", blockImages: false });
		await open(BLOCK, "false");
		expect(changes).toContain("settings");
		expect(changes).not.toContain("resources");
		expect(getCurrentThemeName()).toBe("light");
	});

	it("rechecks a failed settings-only notification before accepting another edit", async () => {
		const { harness, tui, open, saved, client, press } = await start(mode, "watcher");
		await open(BLOCK, "true");
		const writes = vi.spyOn(client, "intent");
		const failed = holdQuery(tui, "settings", "fail all");
		writeFileSync(join(harness.tempDir, "settings.json"), JSON.stringify({ ...saved(), defaultProfile: "open" }));
		await failed.ready;
		failed.stopHolding();
		failed.release();
		await renderedScreen(tui);
		press(ENTER);
		await waitForScreen(tui, "ASK VOLT");
		expect(writes).not.toHaveBeenCalled();
		await open(BLOCK, "false");
	});

	it("retires a picker opened after an early extension notification when reload discovers a theme", async () => {
		const { tui, open, press, beforeReload, saved } = await start(mode, "extensions");
		await open("Theme", "dark");
		const finish = await beforeReload();
		const picker = await open("Theme", "light");
		press(ENTER);
		expect(await waitForScreen(tui, "Select color theme")).not.toContain("new-theme");
		const resources = holdQuery(tui, "resources");
		await finish();
		await resources.ready;
		picker.handleInput?.(DOWN);
		picker.handleInput?.(ENTER);
		resources.release();
		await waitForScreen(tui, "ASK VOLT");
		picker.handleInput?.(ENTER);
		await open("Theme", "light");
		press(ENTER);
		await waitForScreen(tui, "Select color theme", "→ light", "new-theme");
		expect(saved().profiles?.open.theme).toBe("light");
	});

	it("waits for the new profile's resources before opening", async () => {
		const { tui, press, open, row, switchProfile } = await start(mode, "themes");
		await open("Hide thinking", "false");
		const resources = holdQuery(tui, "resources");
		await switchProfile();
		await dismissed(tui);
		const opening = tui.submit("/settings");
		await resources.ready;
		await dismissed(tui);
		resources.release();
		await opening;
		expect(await renderedScreen(tui)).toMatch(/Hide thinking +● On/);
		for (const letter of "Theme") press(letter);
		await row("Theme", "light");
		press(ENTER);
		await waitForScreen(tui, "Select color theme", "→ light", "new-theme");
	});

	it("uses the reload's resources when a later settings notification identifies the profile first", async () => {
		const { tui, client, open, press } = await start(mode, "themes");
		await open("Theme", "dark");
		// The requesting client hears both resources (on reload) and settings (on acceptance).
		const scope = holdQuery(tui, "settings");
		await client.intent("set_profile", { name: "open" });
		await scope.ready;
		await waitForScreen(tui, "ASK VOLT");
		// The superseding check can fetch the resources itself. The old reply must not disturb the new picker.
		const picker = await open("Theme", "light");
		press(ENTER);
		await waitForScreen(tui, "Select color theme", "→ light", "new-theme");
		scope.release();
		await waitForScreen(tui, "Select color theme", "→ light", "new-theme");
		expect(tui.ui.getFocusedComponent()).toBe(picker);
	});

	it.each(["no preview", "extension", "reload"])("keeps a newer theme on retirement: %s", async (source) => {
		const { harness, tui, open, press, access, other, switchModel } = await start(mode);
		await open("Theme", "dark");
		press(ENTER);
		await waitForScreen(tui, "Select color theme");
		if (source !== "no preview") {
			press(DOWN);
			expect(getCurrentThemeName()).toBe("light");
		}
		if (source === "reload") {
			const { settingsManager } = harness.startup.session;
			settingsManager.setTheme("light");
			await settingsManager.flush();
			await other.intent("reload");
			await vi.waitFor(() => expect(access.settingsManager.getTheme()).toBe("light"));
		} else {
			harness.startup.liveState.setTheme("light");
		}
		await waitForScreen(tui, "Select color theme");
		expect(getCurrentThemeName()).toBe("light");
		await switchModel();
		await dismissed(tui);
		expect(getCurrentThemeName()).toBe("light");
		await open("Theme", "light");
		press(ENTER);
		press(DOWN);
		expect(getCurrentThemeName()).not.toBe("light");
		press(ESC);
		expect(getCurrentThemeName()).toBe("light");
	});

	it.each([
		{ label: PADDING, separateHost: false },
		{ label: PADDING, separateHost: true },
		{ label: "Personality", separateHost: false },
		{ label: "Personality", separateHost: true },
	])(
		"rejects $label after activation but before reload (separate host: $separateHost)",
		async ({ label, separateHost }) => {
			const { tui, client, open, press, beforeReload, access, saved } = await start(mode, "blocked", separateHost);
			await open(label, label === PADDING ? "0" : "default");
			const profiles = saved().profiles;
			const finish = await beforeReload();
			const writes = vi.spyOn(client, "intent");
			stepChoice(press);
			await renderedScreen(tui);
			await finish();
			await access.settingsManager.flush();
			await waitForScreen(tui, "ASK VOLT");
			expect(writes).not.toHaveBeenCalled();
			expect(saved().profiles).toEqual(profiles);
		},
	);

	it.each([PADDING, "Personality"])("does not save %s if the host profile check fails", async (label) => {
		const { tui, client, open, press, access, saved, row } = await start(mode, "blocked", true);
		await open(label, label === PADDING ? "0" : "default");
		stepChoice(press);
		const value = label === PADDING ? "1" : "pragmatic";
		await row(label, value);
		const profiles = saved().profiles;
		const writes = vi.spyOn(client, "intent");
		const check = holdQuery(tui, "settings", "fail");
		stepChoice(press);
		await check.ready;
		check.release();
		await row(label, value, "Could not save", "cannot check scope");
		await access.settingsManager.flush();
		expect(writes).not.toHaveBeenCalled();
		expect(saved().profiles).toEqual(profiles);
	});

	it.each([
		{ label: PADDING, initial: "0", final: "2", intents: 0 },
		{ label: "Personality", initial: "default", final: "simplified-technical", intents: 1 },
		{ label: THINKING, initial: "medium", final: "medium", intents: 2 },
	])("drops a superseded $label after a slow profile check", async ({ label, initial, final, intents }) => {
		const { tui, client, open, highlightHigh, press, access, saved, row } = await start(mode, "blocked", true);
		if (label === THINKING) await highlightHigh();
		else await open(label, initial);
		const writes = vi.spyOn(client, "intent");
		const check = holdQuery(tui, "settings");
		if (label === THINKING) press(ENTER);
		else stepChoice(press);
		await check.ready;
		expect(writes).not.toHaveBeenCalled();
		if (label === THINKING) {
			press(ENTER); // Reopen on the still-effective medium level.
			press(ENTER);
		} else {
			press(ENTER);
			press(DOWN);
			press(DOWN);
			press(ENTER);
		}
		await row(label, final);
		const profiles = saved().profiles;
		check.release();
		await row(label, final);
		await access.settingsManager.flush();
		expect(writes).toHaveBeenCalledTimes(intents);
		expect(saved().profiles).toEqual(profiles);
	});

	it("ends a theme preview when the model changes before the edit can apply", async () => {
		const { tui, press, open, switchModel, saved } = await start(mode, "blocked", true);
		await open("Theme", "dark");
		press(ENTER);
		press(DOWN);
		expect(getCurrentThemeName()).toBe("light");
		const check = holdQuery(tui, "settings");
		press(ENTER);
		await check.ready;
		await switchModel();
		check.release();
		await dismissed(tui);
		expect(saved().profiles?.blocked.theme).toBeUndefined();
		expect(getCurrentThemeName()).toBe("dark");
		await open("Theme", "dark");
	});

	it("rejects a mixed-profile opening before the reload notification", async () => {
		const { tui, open, beforeReload } = await start(mode);
		const finish = await beforeReload();
		await tui.submit("/settings");
		await dismissed(tui);
		await finish();
		await open(PADDING, "3");
	});

	it.each([false, true])("checks the profile at readback (newer selector: %s)", async (newer) => {
		const { tui, client, open, press, row, beforeReload } = await start(mode);
		const control = await open("Personality", "default");
		const ack = holdAcknowledgement(tui);
		stepChoice(press);
		await ack.ready;
		await waitForScreen(tui, "Checking Personality");
		const finish = await beforeReload();
		const readback = holdQuery(tui, "settings");
		ack.release();
		await readback.ready;
		if (newer) {
			press(ESC);
			await finish();
			await open("Transport", "auto");
			ack.writes.mockRejectedValueOnce(new Error("new refusal"));
			stepChoice(press);
			await row("Transport", "auto", "new refusal");
		}
		readback.release();
		if (newer) {
			await row("Transport", "auto", "new refusal");
			press(ESC);
		} else {
			await dismissed(tui);
			control.handleInput?.(ENTER);
			expect(ack.writes).toHaveBeenCalledTimes(1);
			await finish();
		}
		expect(await dismissed(tui)).not.toMatch(/Personality:|saved pragmatic/);
		expect((await client.query("settings")).profile).toBe("open");
		await open(PADDING, "3");
	});

	it.each([false, true])(
		"keeps feedback after Escape in the unchanged unnamed profile (separate host: %s)",
		async (separateHost) => {
			const { tui, client, open, press, saved } = await start(mode, "unnamed", separateHost);
			expect((await client.query("settings")).profile).toBe("");
			await open("Personality", "default");
			const ack = holdAcknowledgement(tui);
			stepChoice(press);
			press(ESC);
			await ack.ready;
			ack.release();
			await waitForScreen(tui, "Personality: pragmatic");
			expect(saved().personality).toBe("pragmatic");
			await open("Personality", "pragmatic");
		},
	);

	it.each(["changed", "unchanged", "unverified"])("checks the same log on reconnect: %s profile", async (context) => {
		const { tui, client, connector, access, open, press, row, saved, switchProfile } = await start(
			mode,
			"blocked",
			true,
		);
		const generation = client.sessionGeneration;
		const conversation = tui.store.conversation;
		const control = await open(BLOCK, "true");
		const writes = vi.spyOn(client, "intent");
		const reconnect = gate();
		connector.reopen = reconnect.wait();
		connector.lose();
		await vi.waitFor(() => expect(client.disconnected).toBe(true));
		if (context !== "unchanged") await switchProfile();
		press(ENTER);
		expect(writes).not.toHaveBeenCalled();
		await row(BLOCK, "true");
		const scope = holdQuery(tui, "settings", context === "unverified" ? "fail" : "first");
		reconnect.release();
		await scope.ready;
		expect(client.disconnected).toBe(false);
		expect(tui.store.conversation).toBe(conversation);
		expect(client.sessionGeneration).toBe(generation);
		press(ENTER);
		expect(writes).not.toHaveBeenCalled();
		await row(BLOCK, "true");
		scope.release();
		await renderedScreen(tui);
		expect(saved().profiles).toMatchObject({
			blocked: { images: { blockImages: true } },
			open: { images: { blockImages: false } },
		});
		expect(access.defaultEditor.getPaddingX()).toBe(context === "changed" ? 3 : 0);
		if (context === "unchanged") {
			expect(tui.ui.getFocusedComponent()).toBe(control);
			press(ENTER);
			await row(BLOCK, "false");
			expect(writes).toHaveBeenCalledTimes(1);
			expect(saved().profiles?.blocked.images?.blockImages).toBe(false);
		} else {
			await dismissed(tui);
			control.handleInput?.(ENTER);
			expect(writes).not.toHaveBeenCalled();
			expect(await client.query("settings")).toMatchObject({ profile: "open", blockImages: false });
			await open(BLOCK, "false");
			expect(access.defaultEditor.getPaddingX()).toBe(3);
			expect(getCurrentThemeName()).toBe("light");
		}
	});

	it("lets Escape unwind a read-only theme preview over a pending move", async () => {
		const { tui, open, press, holdMove, saved } = await start(mode, "unnamed", true);
		const picker = await open("Theme", "dark");
		press(ENTER);
		press(DOWN);
		await waitForScreen(tui, "Select color theme", "→ light");
		const finish = await holdMove();
		press(DOWN);
		press(ENTER);
		expect(tui.ui.getFocusedComponent()).toBe(picker);
		expect(getCurrentThemeName()).toBe("light");
		press(ESC);
		await waitForScreen(tui, "> Theme", "dark");
		expect(getCurrentThemeName()).toBe("dark");
		press(ESC);
		await waitForScreen(tui, "Switching conversations", "escape to go back");
		await finish();
		expect(saved().theme).toBe("dark");
	});

	it("drops queued and new Warnings edits while moving and retires the submenu on arrival", async () => {
		const { tui, open, press, holdMove, saved } = await start(mode, "unnamed", true);
		const picker = await open("Warnings", "configure");
		const first = holdAcknowledgement(tui);
		press(ENTER);
		await first.ready;
		press(DOWN);
		stepChoice(press);
		await waitForScreen(tui, "Checking Context usage");
		const finish = await holdMove();
		expect(tui.ui.getFocusedComponent()).toBe(picker);
		press(ENTER);
		first.release();
		await finish();
		await dismissed(tui);
		picker.handleInput?.(ENTER);
		expect(first.writes.mock.calls.map(([name]) => name)).toEqual(["set_settings", "switch_session"]);
		expect(saved().warnings).toEqual({ anthropicExtraUsage: false });
		await open("Anthropic extra usage", "false");
	});

	it("a queued /clear supersedes a reconnect scope check without releasing the next one", async () => {
		const { tui, client, connector, press, open, row } = await start(mode, "blocked", true);
		const conversation = tui.store.conversation;
		const reconnect = gate();
		connector.reopen = reconnect.wait();
		connector.lose();
		await vi.waitFor(() => expect(client.disconnected).toBe(true));
		const writes = vi.spyOn(client, "intent");
		const moving = tui.submit("/clear");
		await vi.waitFor(() => expect(writes.mock.calls[0]?.[0]).toBe("new_session"));
		const previous = holdQuery(tui, "settings");
		reconnect.release();
		await previous.ready;
		await moving;
		expect(tui.store.conversation).not.toBe(conversation);
		await open(BLOCK, "true");
		const next = holdQuery(tui, "settings");
		connector.lose();
		await next.ready;
		previous.release();
		await renderedScreen(tui);
		press(ENTER);
		await row(BLOCK, "true");
		expect(writes).toHaveBeenCalledTimes(1);
		next.release();
		await renderedScreen(tui);
		press(ENTER);
		await row(BLOCK, "false");
	});

	it("does not advance or save a local choice across the reconnect gap", async () => {
		const { tui, connector, access, open, press, row, saved } = await start(mode, "blocked", true);
		await open(PADDING, "0");
		const reconnect = gate();
		connector.reopen = reconnect.wait();
		connector.lose();
		stepChoice(press);
		await row(PADDING, "0");
		const scope = holdQuery(tui, "settings");
		reconnect.release();
		await scope.ready;
		stepChoice(press);
		await row(PADDING, "0");
		await access.settingsManager.flush();
		expect(access.defaultEditor.getPaddingX()).toBe(0);
		expect(saved().profiles?.blocked.editorPaddingX).toBe(0);
		scope.release();
		await renderedScreen(tui);
		stepChoice(press);
		await row(PADDING, "1");
		expect(saved().profiles?.blocked.editorPaddingX).toBe(1);
	});

	it.each(["changed", "override", "unchanged"])("matches Block images to the provider: %s", async (context) => {
		const { harness, tui, client, open, press, row, saved, switchProfile } = await start(
			mode,
			context === "override" ? "override" : "blocked",
		);
		expect((await client.query("conversation_info")).projectTrusted).toBe(true);
		await open(BLOCK, "true");
		if (context === "override") {
			press(ENTER);
			await row(BLOCK, "true", "saved false", "does not apply here");
			expect(saved().profiles?.blocked.images?.blockImages).toBe(false);
			expect(JSON.parse(readFileSync(join(harness.startup.cwd, ".volt", "settings.json"), "utf8"))).toEqual(
				override,
			);
		}
		expect((await client.query("settings")).blockImages).toBe(true);
		const blocked = context === "unchanged";
		if (!blocked) {
			await switchProfile();
			const screen = await dismissed(tui);
			if (context === "override") {
				expect(screen).toContain("Block images: saved false, but it does not apply here.");
				expect(screen).toContain("Effective value when checked: true");
				expect(screen).not.toContain("Current value: true");
			}
			await open(BLOCK, "false");
		}
		await row(BLOCK, String(blocked));
		expect((await client.query("settings")).blockImages).toBe(blocked);
		press(ESC);
		const seen: string[][] = [];
		harness.faux.setResponses([
			(request) => {
				const user = request.messages.findLast((message) => message.role === "user");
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
	});

	it.each(["picker", "lookup", "acknowledgement", "away and back", "unchanged"])(
		"checks the model before each thinking intent: %s",
		async (stage) => {
			const { tui, client, press, open, row, highlightHigh, switchModel, saved } = await start(mode);
			const picker = await highlightHigh();
			const ack = stage === "acknowledgement" ? holdAcknowledgement(tui) : undefined;
			const writes = ack?.writes ?? vi.spyOn(client, "intent");
			if (stage === "unchanged") {
				press(ENTER);
				await row(THINKING, "high");
				expect(tui.store.state.thinkingLevel).toBe("high");
				expect(saved().defaultThinkingLevel).toBe("high");
				expect(writes.mock.calls.map(([name]) => name)).toEqual([
					"set_thinking_level",
					"set_default_thinking_level",
				]);
				return;
			}
			const pending = ack ?? (stage === "picker" ? undefined : holdQuery(tui, "models"));
			if (pending) {
				press(ENTER);
				await pending.ready;
				await waitForScreen(tui, "Checking Thinking level");
			}
			await switchModel();
			expect(tui.store.state.thinkingLevel).toBe("off");
			if (stage === "away and back") await switchModel("think");
			if (!pending) picker.handleInput?.(ENTER);
			pending?.release();
			expect(await dismissed(tui)).not.toMatch(/saved high|Thinking level: high/);
			expect(writes.mock.calls.map(([name]) => name)).toEqual(ack ? ["set_thinking_level"] : []);
			expect(saved().defaultThinkingLevel).toBe("medium");
			if (stage !== "away and back") {
				await open(THINKING, "off");
				press(ENTER);
				const screen = await waitForScreen(tui, "Thinking Level", "→ off");
				expect(screen).not.toMatch(/minimal|low|medium|high|max/);
			}
		},
	);

	it.each(["lookup", "acknowledgement", "queued warning"])(
		"checks the live profile before a delayed write, even ahead of the reload: %s",
		async (stage) => {
			const { tui, client, press, open, highlightHigh, beforeReload, saved } = await start(mode, "blocked", true);
			if (stage === "queued warning") {
				await open("Warnings", "configure");
			} else await highlightHigh();
			const ack = stage === "lookup" ? undefined : holdAcknowledgement(tui);
			const writes = ack?.writes ?? vi.spyOn(client, "intent");
			const pending = ack ?? holdQuery(tui, "models");
			press(ENTER);
			await pending.ready;
			if (stage === "queued warning") {
				press(DOWN);
				stepChoice(press);
				await waitForScreen(tui, "Checking Context usage");
			}
			const finish = await beforeReload();
			pending.release();
			await dismissed(tui);
			expect(writes).toHaveBeenCalledTimes(ack ? 1 : 0);
			await finish();
			await open(BLOCK, "false");
			expect(saved().profiles?.open.defaultThinkingLevel).toBeUndefined();
			expect(saved().profiles?.open.warnings).toBeUndefined();
		},
	);

	it.each([true, false])("preserves the question covering settings (model changed: %s)", async (changed) => {
		const { harness, tui, client, press, open, access, highlightHigh, switchModel } = await start(mode);
		const picker = await highlightHigh();
		const writes = vi.spyOn(client, "intent");
		const answers = vi.spyOn(client, "answer");
		const response = harness.startup.liveState.request({
			kind: "user_input",
			questions: [
				{
					id: "color",
					header: "Color",
					question: "Which color?",
					options: [
						{ label: "Blue", description: "First option" },
						{ label: "Green", description: "Second option" },
					],
				},
			],
		});
		await waitForScreen(tui, "Which color?");
		const question = tui.ui.getFocusedComponent();
		if (changed) {
			await switchModel();
			picker.handleInput?.(ENTER);
		}
		expect(await renderedScreen(tui)).toContain("Which color?");
		expect(tui.ui.getFocusedComponent()).toBe(question);
		expect(writes).not.toHaveBeenCalled();
		press(DOWN);
		press(ENTER);
		expect(await response).toMatchObject({
			status: "answered",
			response: { answers: { color: { answers: ["Green"] } } },
		});
		expect(answers).toHaveBeenCalledTimes(1);
		if (!changed) {
			await waitForScreen(tui, "Thinking Level", "→ high");
			expect(tui.ui.getFocusedComponent()).toBe(picker);
			press(ESC);
			press(ESC);
		}
		await dismissed(tui);
		press("draft");
		expect(access.defaultEditor.getText()).toBe("draft");
		await open(THINKING, changed ? "off" : "medium");
		press(ESC);
		await dismissed(tui);
	});

	it("does not mount a delayed opening over a host confirmation", async () => {
		const { tui, harness, press, open } = await start(mode);
		const models = holdQuery(tui, "models");
		const opening = tui.submit("/settings");
		await models.ready;
		const answer = harness.startup.liveState.request({ kind: "confirm", title: "Continue?", message: "Confirm" });
		await waitForScreen(tui, "Continue?");
		const question = tui.ui.getFocusedComponent();
		models.release();
		await opening;
		expect(await renderedScreen(tui)).toContain("Continue?");
		expect(tui.ui.getFocusedComponent()).toBe(question);
		press(ESC);
		expect(await answer).toMatchObject({ status: "answered", response: { cancelled: true } });
		await dismissed(tui);
		await open(PADDING, "0");
	});

	it("keeps the work inspector focused when its underlying selector retires", async () => {
		const { tui, access, open, press, switchModel } = await start(mode);
		await open(PADDING, "0");
		press("\x1bj");
		await waitForScreen(tui, "No work in this conversation.");
		const inspector = tui.ui.getFocusedComponent();
		await switchModel();
		expect(await renderedScreen(tui)).toContain("No work in this conversation.");
		expect(tui.ui.getFocusedComponent()).toBe(inspector);
		press(ESC);
		await dismissed(tui);
		press("draft");
		expect(access.defaultEditor.getText()).toBe("draft");
		await open(THINKING, "off");
	});

	it("settles an acknowledgement received between snapshots of the same model", async () => {
		const { tui, holdSnapshot, press, open, row } = await start(mode);
		const control = await open("Personality", "default");
		const ack = holdAcknowledgement(tui);
		stepChoice(press);
		await ack.ready;
		const release = await holdSnapshot();
		ack.release();
		await waitForScreen(tui, "Checking Personality");
		release();
		await row("Personality", "pragmatic");
		expect(tui.store.state.model?.modelId).toBe("think");
		expect(tui.ui.getFocusedComponent()).toBe(control);
		press(ESC);
		await waitForScreen(tui, "Personality: pragmatic");
	});

	it("retires a selector when the conversation first acquires a model", async () => {
		const { harness, tui, open, other, switchModel, client, saved } = await start(mode, "no model");
		expect(tui.store.state.model).toBeNull();
		const control = await open(BLOCK, "false");
		// Restore the fixture's faux provider to the catalog, then have the other client select its model.
		writeFileSync(join(harness.tempDir, "settings.json"), JSON.stringify({ ...saved(), extensions: {} }));
		await other.intent("reload");
		await switchModel();
		await dismissed(tui);
		const writes = vi.spyOn(client, "intent");
		control.handleInput?.(ENTER);
		expect(writes).not.toHaveBeenCalled();
		await open(THINKING, "off");
	});

	it("rejects a model switch while opening waits for the new profile's themes", async () => {
		const { tui, open, switchProfile, switchModel } = await start(mode, "themes");
		await open(BLOCK, "true");
		const resources = holdQuery(tui, "resources");
		await switchProfile();
		await resources.ready;
		await dismissed(tui);
		const opening = tui.submit("/settings");
		await dismissed(tui);
		await switchModel();
		resources.release();
		await opening;
		await dismissed(tui);
		await open(THINKING, "off");
	});

	it("rejects an opening that spanned a switch away and back", async () => {
		const { tui, switchModel, open } = await start(mode);
		const models = holdQuery(tui, "models");
		const opening = tui.submit("/settings");
		await models.ready;
		await switchModel();
		await switchModel("think");
		models.release();
		await opening;
		await dismissed(tui);
		await open(PADDING, "0");
	});

	it("does not let an edit's delayed scope refresh dismiss the new profile's controls", async () => {
		const { tui, open, press, row, switchProfile } = await start(mode, "override");
		await open(BLOCK, "true");
		// Hold all settings replies for this edit, including the catalog and display scope refresh.
		const held = holdQuery(tui, "settings", "all");
		press(ENTER);
		await held.ready;
		await waitForScreen(tui, "Checking Block images");
		held.stopHolding();
		await switchProfile();
		await dismissed(tui);
		await open(PADDING, "3");
		stepChoice(press);
		await row(PADDING, "0");
		held.release();
		await row(PADDING, "0");
		press(ESC);
		expect(await dismissed(tui)).not.toContain("saved false");
	});

	it.each(["opening", "readback"])("does not revive an old %s over new feedback", async (stage) => {
		const { tui, open, row, press, client, switchModel } = await start(mode, "override");
		if (stage === "readback") await open(BLOCK, "true");
		const ack = stage === "readback" ? holdAcknowledgement(tui) : undefined;
		if (ack) {
			press(ENTER);
			await ack.ready;
			await waitForScreen(tui, "Checking Block images");
		}
		const held = holdQuery(tui, "settings");
		const opening = ack ? ack.release() : tui.submit("/settings");
		await held.ready;
		await switchModel();
		await dismissed(tui);
		await open("Personality", "default");
		vi.spyOn(client, "intent").mockRejectedValueOnce(new Error("fresh feedback"));
		stepChoice(press);
		await row("Personality", "default", "fresh feedback");
		held.release();
		await opening;
		await row("Personality", "default", "fresh feedback");
		press(ESC);
		expect(await dismissed(tui)).not.toContain("saved false");
	});

	it.each(["model change", "profile change", "disconnect", "same model", "no model"])(
		"checks a queued Warnings edit: %s",
		async (context) => {
			const { tui, press, open, switchModel, switchProfile, saved, holdSnapshot, row, client, connector } =
				await start(
					mode,
					context === "no model" ? "no model" : context === "profile change" ? "blocked" : "unnamed",
					context === "disconnect" || context === "profile change",
				);
			const model = context === "no model" ? null : expect.objectContaining({ modelId: "think" });
			expect(tui.store.state.model).toEqual(model);
			await open("Warnings", "configure");
			const first = holdAcknowledgement(tui);
			press(ENTER);
			await first.ready;
			press(DOWN);
			stepChoice(press);
			await waitForScreen(tui, "Checking Context usage");
			if (context === "profile change") {
				// A separate host has no in-process settings reader. Its new snapshot alone cannot verify the profile.
				const scope = holdQuery(tui, "settings", "all");
				await switchProfile();
				await scope.ready;
				await client.caughtUp();
				expect(tui.store.state.model).toEqual(model);
				first.release();
				await renderedScreen(tui);
				expect(first.writes).toHaveBeenCalledTimes(1);
				scope.release();
				await waitForScreen(tui, "ASK VOLT");
				await open("Warnings", "configure");
				await row("Anthropic extra usage", "true", "350k");
				expect(first.writes).toHaveBeenCalledTimes(1);
				expect(saved().profiles?.blocked.warnings).toEqual({ anthropicExtraUsage: false });
				expect(saved().profiles?.open.warnings).toBeUndefined();
				return;
			}
			if (context === "model change") {
				await switchModel();
				first.release();
				await dismissed(tui);
			} else if (context === "disconnect") {
				const reconnect = gate();
				connector.reopen = reconnect.wait();
				connector.lose();
				expect(client.disconnected).toBe(true);
				first.release();
				await renderedScreen(tui);
				reconnect.release();
				await row("Context usage", "350k", "Could not save");
			} else {
				const release = await holdSnapshot();
				first.release();
				await waitForScreen(tui, "Checking Context usage");
				expect(first.writes).toHaveBeenCalledTimes(1);
				release();
				await row("Context usage", "500k");
				press(DOWN);
				await row("Anthropic extra usage", "false");
				expect(tui.store.state.model).toEqual(model);
				expect(first.writes).toHaveBeenCalledTimes(2);
				expect(saved().warnings).toEqual({ anthropicExtraUsage: false, contextTokens: 500_000 });
				expect((await client.query("settings")).warnings).toEqual(saved().warnings);
				return;
			}
			expect(first.writes).toHaveBeenCalledTimes(1);
			expect(saved().warnings).toEqual({ anthropicExtraUsage: false });
		},
	);
});
