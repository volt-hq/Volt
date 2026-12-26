/**
 * `/reload` shows the host's errors, but not its warnings (#1806). A warning
 * it held back shows after the next move (#1818), and what the user was shown
 * before or by the reload is not repeated there.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getModels } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const [claude] = getModels("anthropic");
if (!claude) throw new Error("Volt lists no Anthropic model");

/** Every conversation runs the Claude model: at start, after `/clear`, and a resumed one that names no model. */
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
	defaultProvider: "anthropic",
	defaultModel: claude.id,
};

const API_KEY = "sk-ant-api03-test";
const SUBSCRIPTION_TOKEN = "sk-ant-oat01-test";

const EXTRA_USAGE = "Anthropic subscription auth is active";
const LOAD_PROBLEM = "guard cannot load";
const MODELS_ERROR = "models.json error:";

type Move = "/clear" | "/resume";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

describe.each(["regular", "fullscreen"] as const)(
	"regression #1818: a warning /reload held back, %s mode",
	(tuiMode) => {
		/** The terminal on a conversation of the Claude model, with `credential` as Anthropic's key. */
		async function start(
			credential: string,
			options: TuiHarnessOptions = {},
		): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
			const harness = await createTuiHarness({ globalSettings: SETTINGS, modelFromLog: true, ...options });
			cleanups.push(() => harness.cleanup());
			useCredential(harness, credential);
			return { harness, tui: await harness.startMode({ tuiMode, columns: 200, rows: 30 }) };
		}

		function useCredential(harness: TuiHarness, credential: string): void {
			harness.startup.session.modelRegistry.authStorage.setRuntimeApiKey("anthropic", credential);
		}

		/** What the host reports of the conversation shown, and the screen once the TUI had the same answer. */
		async function reported(tui: TuiModeFixture): Promise<{ reports: string; screen: string }> {
			const { diagnostics, notices } = await tui.store.client.query("resources");
			return { reports: JSON.stringify({ diagnostics, notices }), screen: await renderedScreen(tui) };
		}

		async function reload(tui: TuiModeFixture) {
			await tui.submit("/reload");
			await waitForScreen(tui, "Reloaded keybindings");
			return reported(tui);
		}

		async function move(harness: TuiHarness, tui: TuiModeFixture, how: Move) {
			const left = tui.store.conversation;
			if (how === "/clear") await tui.submit("/clear");
			else expect(await tui.resume(await harness.storeSession())).toMatchObject({ cancelled: false });
			await waitForScreen(tui, how === "/clear" ? "New session started" : "Resumed session");
			expect(tui.store.conversation).toBeDefined();
			expect(tui.store.conversation).not.toBe(left);
			return reported(tui);
		}

		describe.each([1, 2])("after %i reload(s)", (reloads) => {
			it.each<[Move, Move]>([
				["/clear", "/resume"],
				["/resume", "/clear"],
			])("shows once after %s, and not again after %s", async (first, second) => {
				const { harness, tui } = await start(API_KEY);
				const before = await reported(tui);
				expect(before.reports).not.toContain(EXTRA_USAGE);
				expect(before.screen).not.toContain(EXTRA_USAGE);

				useCredential(harness, SUBSCRIPTION_TOKEN);
				for (let count = 0; count < reloads; count++) {
					const reloaded = await reload(tui);
					expect(reloaded.reports).toContain(EXTRA_USAGE);
					expect(reloaded.screen).not.toContain(EXTRA_USAGE);
				}

				const moved = await move(harness, tui, first);
				expect(moved.reports).toContain(EXTRA_USAGE);
				expect(moved.screen.split(EXTRA_USAGE)).toHaveLength(2);

				const movedOn = await move(harness, tui, second);
				expect(movedOn.reports).toContain(EXTRA_USAGE);
				expect(movedOn.screen).not.toContain(EXTRA_USAGE);
			});

			it("is not repeated by a move when it showed before the reload", async () => {
				const { harness, tui } = await start(SUBSCRIPTION_TOKEN);
				await waitForScreen(tui, EXTRA_USAGE);

				const later = [];
				for (let count = 0; count < reloads; count++) later.push(await reload(tui));
				for (const how of ["/clear", "/resume"] as const) later.push(await move(harness, tui, how));
				for (const { reports, screen } of later) {
					expect(reports).toContain(EXTRA_USAGE);
					expect(screen).not.toContain(EXTRA_USAGE);
				}
			});
		});

		it("does not repeat after a move the load problem and the host's error a reload showed", async () => {
			let broken = false;
			const { harness, tui } = await start(API_KEY, {
				extensions: [
					{
						manifest: { id: "guard", displayName: "guard" },
						factory: () => {
							if (broken) throw new Error(LOAD_PROBLEM);
						},
					},
				],
			});
			const before = await reported(tui);
			for (const report of [LOAD_PROBLEM, MODELS_ERROR]) expect(before.reports).not.toContain(report);

			broken = true;
			writeFileSync(join(harness.tempDir, "models.json"), "{ not json");
			const reloaded = await reload(tui);
			for (const report of [LOAD_PROBLEM, MODELS_ERROR]) expect(reloaded.screen).toContain(report);

			const moved = await move(harness, tui, "/clear");
			for (const report of [LOAD_PROBLEM, MODELS_ERROR]) {
				expect(moved.reports).toContain(report);
				expect(moved.screen).not.toContain(report);
			}
		});
	},
);
