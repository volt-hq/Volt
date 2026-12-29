import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createProviderError, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { resetCapabilitiesCache, setCapabilities } from "@hansjm10/volt-tui";
import { afterEach, expect, it, vi } from "vitest";
import type { SettingsManager } from "../../src/core/settings-manager.ts";
import type { TranscriptRows } from "../../src/modes/interactive/client/transcript-rows.ts";
import type { TranscriptView } from "../../src/modes/interactive/client/transcript-view.ts";
import { encodeSolidPng } from "../utilities/test-images.ts";
import {
	createTuiHarness,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

const EXPAND_TURNS = "\x1bo";
const before = "Before the change";
const after = "After the change";
const reply = "Both views are ready.";
const screen = { columns: 110, rows: 60 };
let harness: TuiHarness | undefined;

afterEach(async () => {
	await harness?.cleanup();
	resetCapabilitiesCache();
});

function access(tui: TuiModeFixture) {
	return tui.mode as unknown as {
		chatContainer: TranscriptRows;
		transcript: TranscriptView;
		settingsManager: SettingsManager;
	};
}

async function start(
	tuiMode: "regular" | "fullscreen",
	outcome: "stop" | "aborted" | "error" = "stop",
	extension?: TuiHarnessOptions["extension"],
) {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	harness = await createTuiHarness({
		extension,
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			retry: { enabled: false },
			terminal: { showImages: true, imageWidthCells: 60 },
		},
	});
	const paths = ["inspect-one.png", "inspect-two.png", "inspect-three.png", "a.png", "b.png"];
	for (const [i, path] of paths.entries())
		writeFileSync(join(harness.tempDir, path), await encodeSolidPng(1000, 30 + i * 10));
	const session = harness.startup.session;
	const tui = await harness.startMode({ tuiMode, ...screen });
	harness.faux.setResponses([
		fauxAssistantMessage(
			paths.slice(0, 3).map((path) => fauxToolCall("read", { path })),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("present", {
				images: [
					{ path: "a.png", caption: before },
					{ path: "b.png", caption: after },
				],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(reply, {
			stopReason: outcome,
			...(outcome === "error" ? { error: createProviderError("server", "the provider failed") } : {}),
		}),
	]);
	await session.prompt("Compare the screenshots.");
	await session.waitForIdle();
	for (const path of paths) unlinkSync(join(harness.tempDir, path));
	return { tui, host: harness };
}

function gallery(tui: TuiModeFixture, folded: boolean) {
	const rows = access(tui).chatContainer;
	const frame = (folded ? rows.list : rows).render(screen.columns);
	const text = frame.lines.join("\n");
	expect(text.split(before)).toHaveLength(2);
	expect(text.split(after)).toHaveLength(2);
	expect(frame.images).toHaveLength(folded ? 2 : 5);
	if (folded) {
		expect(text).not.toContain("inspect-one.png");
		expect(text).not.toContain("Final images");
		expect(text.indexOf("Worked")).toBeLessThan(text.indexOf(before));
		expect(text.indexOf(before)).toBeLessThan(text.indexOf(after));
		expect(text.indexOf(after)).toBeLessThan(text.indexOf(reply));
	}
	return frame.images.map((image) => image.contentKey);
}

function expectFallbacks(tui: TuiModeFixture, first = "1000x60", folded = true) {
	const rows = access(tui).chatContainer;
	const frame = (folded ? rows.list : rows).render(screen.columns);
	const lines = frame.lines.map((line) => stripVTControlCharacters(line).trim()).filter(Boolean);
	expect(frame.images).toHaveLength(0);
	expect(lines[lines.indexOf(before) + 1]).toContain(first);
	expect(lines[lines.indexOf(after) + 1]).toContain("1000x70");
}

it("keeps an unsupported first image in its own slot when folded and expanded", async () => {
	// Solid 1000x60 AVIF, in place of the first PNG only.
	const avif =
		"AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAfAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAPoAAAAPAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAnbWRhdAoHGCV+ftsAgDIUFAAAACgAACABxXhQZ7Pv8WRJQIA=";
	const { tui, host } = await start("fullscreen", "stop", (volt) => {
		volt.on("tool_result", (event) => {
			if (event.toolName !== "present") return;
			return {
				content: [event.content[0], { type: "image", mimeType: "image/avif", data: avif }, event.content[2]],
			};
		});
	});
	await waitForScreen(tui, "4 tool calls", before, after, reply);
	expect(host.startup.session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
		content: [{ type: "text" }, { mimeType: "image/avif" }, { mimeType: "image/png" }],
		details: { finalImages: [{ caption: before }, { caption: after }] },
	});
	const { settingsManager, transcript } = access(tui);
	settingsManager.setShowImages(false);
	transcript.applyDisplaySettings();
	expectFallbacks(tui, "[Image 1 unavailable]");
	tui.terminal.sendInput(EXPAND_TURNS);
	await waitForScreen(tui, "Final images", before, after);
	expectFallbacks(tui, "[Image 1 unavailable]", false);
});

it("keeps only the two selected images through folding, Alt+O, display changes and reopening without files", async () => {
	const { tui, host } = await start("fullscreen");
	await waitForScreen(tui, "4 tool calls", before, after, reply);
	const selected = gallery(tui, true);
	tui.terminal.sendInput(EXPAND_TURNS);
	await waitForScreen(tui, "inspect-one.png", "Final images", before, after);
	expect(gallery(tui, false).slice(-2)).toEqual(selected);
	tui.terminal.sendInput(EXPAND_TURNS);
	await waitForScreen(tui, "4 tool calls", before, after);
	expect(gallery(tui, true)).toEqual(selected);
	const { settingsManager, transcript, chatContainer } = access(tui);
	settingsManager.setImageWidthCells(30);
	transcript.applyDisplaySettings();
	expect(chatContainer.list.render(110).images).toMatchObject([{ columns: 30 }, { columns: 30 }]);
	settingsManager.setShowImages(false);
	transcript.applyDisplaySettings();
	await waitForScreen(tui, before, after, "[Image:");
	expectFallbacks(tui);
	settingsManager.setShowImages(true);
	transcript.applyDisplaySettings();
	gallery(tui, true);
	await settingsManager.flush();
	const ref = host.startup.session.sessionRef!;
	const closed = Promise.withResolvers<void>();
	const unsubscribe = host.host.onClosed((conversation) => {
		if (conversation.id === ref.sessionId) closed.resolve();
	});
	expect(await tui.resume(await host.storeSession())).toMatchObject({ cancelled: false });
	await closed.promise;
	unsubscribe();
	expect(await tui.resume(ref)).toMatchObject({ cancelled: false });
	await waitForScreen(tui, "4 tool calls", before, after, reply);
	gallery(tui, true);
	access(tui).settingsManager.setShowImages(false);
	access(tui).transcript.applyDisplaySettings();
	expectFallbacks(tui);
});

it("shows the images once in regular mode and folds only the work in /transcript", async () => {
	const { tui } = await start("regular");
	await waitForScreen(tui, "inspect-one.png", before, after, reply);
	gallery(tui, false);
	await tui.submit("/transcript");
	await waitForScreen(tui, "Transcript", "4 tool calls", before, after);
	gallery(tui, true);
	setCapabilities({ images: null, trueColor: true, hyperlinks: false });
	const { list } = access(tui).chatContainer;
	const frame = list.render(screen.columns);
	expect(frame.images).toHaveLength(0);
	expect(frame.lines.filter((line) => line.includes("[Image:"))).toHaveLength(2);
	expect(frame.lines.join("\n")).toContain(after);
});

it.each(["aborted", "error"] as const)("leaves an unfinished turn expanded (%s)", async (outcome) => {
	const { tui } = await start("fullscreen", outcome);
	await waitForScreen(tui, "inspect-one.png", before, after);
	await vi.waitFor(() => expect(access(tui).chatContainer.list.render(screen.columns).images).toHaveLength(5));
	expect(tui.screen()).not.toContain("Worked for");
});
