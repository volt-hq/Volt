// Regression: https://github.com/volt-hq/Volt/issues/1948
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { createJimp } from "@jimp/core";
import png from "@jimp/js-png";
import { describe, expect, it, onTestFinished } from "vitest";
import { imageDimensions } from "../../../src/core/code-mode/images.ts";
import type { Settings } from "../../../src/core/settings-manager.ts";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const Image = createJimp({ formats: [png], plugins: [] });
const wide = { width: 3200, height: 120 };
const resized = { width: 2000, height: 75 };
const small = { width: 32, height: 12 };

async function setup(autoResize: boolean, project?: Settings) {
	const harness = await createTuiHarness({
		globalSettings: { codeMode: { enabled: true }, images: { autoResize } },
		models: [{ id: "faux-1", input: ["text", "image"] }],
		beforeCreate(manager) {
			if (!project) return;
			const dir = join(manager.getCwd(), ".volt");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "settings.json"), JSON.stringify(project));
		},
	});
	onTestFinished(() => harness.cleanup());
	const widePng = await new Image(wide).getBuffer("image/png");
	writeFileSync(join(harness.tempDir, "wide.png"), widePng);
	writeFileSync(join(harness.tempDir, "small.png"), await new Image(small).getBuffer("image/png"));
	return { harness, widePng };
}

async function expectImages(harness: TuiHarness, tui: TuiModeFixture, imageAutoResize: boolean, blockImages = false) {
	await expect.poll(() => tui.store.client.query("settings")).toMatchObject({ imageAutoResize, blockImages });
	const probes = [
		{ path: "wide.png", size: imageAutoResize ? resized : wide },
		{ path: "small.png", size: small },
	].flatMap(({ path, size }) => {
		const read = fauxToolCall("read", { path });
		const show = fauxToolCall("run_code", {
			description: `Show ${path}`,
			code: `image(await tools.read(${JSON.stringify({ path })}))`,
		});
		return [read, show].map((call) => ({ call, path, size }));
	});
	let messages: Context["messages"] = [];
	harness.faux.setResponses([
		fauxAssistantMessage(
			probes.map(({ call }) => call),
			{ stopReason: "toolUse" },
		),
		(context) => {
			messages = context.messages;
			return fauxAssistantMessage("Done");
		},
	]);
	await tui.submit("Inspect the images");
	await tui.store.client.waitForIdle();

	// The provider also sees earlier turns with the same paths but different settings.
	for (const { call, path, size } of probes) {
		const result = messages.find((message) => message.role === "toolResult" && message.toolCallId === call.id);
		if (result?.role !== "toolResult") throw new Error(`Missing ${call.name} result for ${path}`);
		expect(result.isError).toBe(false);
		const images = result.content.filter((block) => block.type === "image");
		if (blockImages) {
			expect(images).toHaveLength(0);
			expect(result.content).toContainEqual({ type: "text", text: "Image reading is disabled." });
		} else {
			const sizes = images.map(({ data }) => imageDimensions(Buffer.from(data, "base64")));
			expect.soft(sizes, `${call.name} ${path}, autoResize=${imageAutoResize}`).toEqual([size]);
		}
	}
}

describe.each(["regular", "fullscreen"] as const)("live image resizing in %s mode", (tuiMode) => {
	it.each([true, false])("follows /settings and undo, initially %s", async (initial) => {
		const { harness } = await setup(initial);
		const tui = await harness.startMode({ tuiMode });
		await expectImages(harness, tui, initial);
		for (const enabled of [!initial, initial]) {
			await tui.submit("/settings");
			await waitForScreen(tui, "Type to search");
			tui.terminal.sendInput("resize");
			await waitForScreen(tui, "→ Auto-resize images");
			tui.terminal.sendInput("\r");
			tui.terminal.sendInput("\x1b");
			await expectImages(harness, tui, enabled);
		}
		expect(harness.events.filter((event) => event.type === "session_start")).toHaveLength(1);
	});
});

it.each([
	{ source: "project", enabled: false, project: { images: { autoResize: false } } },
	{
		source: "project profile",
		enabled: true,
		project: { defaultProfile: "work", profiles: { work: { images: { autoResize: true } } } },
	},
])("uses the $source override instead of the saved preference", async ({ enabled, project }) => {
	const { harness } = await setup(enabled, project);
	const tui = await harness.startMode();
	await tui.store.client.intent("set_settings", { imageAutoResize: !enabled });
	expect(harness.startup.session.settingsManager.getGlobalEffectiveSettings().images?.autoResize).toBe(!enabled);
	await expectImages(harness, tui, enabled);
});

it("blocks both tools' images independently of resizing until unblocked", async () => {
	const { harness } = await setup(true);
	const tui = await harness.startMode();
	await tui.store.client.intent("set_settings", { blockImages: true });
	await expectImages(harness, tui, true, true);
	await tui.store.client.intent("set_settings", { imageAutoResize: false });
	await expectImages(harness, tui, false, true);
	await tui.store.client.intent("set_settings", { blockImages: false });
	await expectImages(harness, tui, false);
});

it("honors fixed SDK read options and resizes by default", async () => {
	const { harness, widePng } = await setup(false);
	for (const options of [{ autoResizeImages: false }, { autoResizeImages: true }, undefined]) {
		const read = createReadTool(harness.tempDir, options);
		const result = await read.execute("read", { path: "wide.png" });
		const image = result.content.find((block) => block.type === "image");
		if (!image) throw new Error("Expected an image from read");
		if (options?.autoResizeImages === false) expect(image.data).toBe(widePng.toString("base64"));
		else expect(imageDimensions(Buffer.from(image.data, "base64"))).toEqual(resized);
	}
});
