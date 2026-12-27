/**
 * Tests for terminal image capability detection, lazy out-of-band rendering, and native encoding
 */

import assert from "node:assert";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Image } from "../src/components/image.ts";
import {
	applyDeviceAttributes,
	clearPreparedImages,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	detectCapabilities,
	getCapabilities,
	getPreparedImageStats,
	hyperlink,
	isSixelSupportedByDA1,
	prepareTerminalImageHandle,
	probeImageBytes,
	registerPreparedImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setTerminalBackgroundColor,
	TERMINAL_IMAGE_LIMITS,
} from "../src/terminal-image.ts";
import { encodeRgbaPng, solidPngBase64, solidRgba } from "./test-png.ts";

const ENV_KEYS = [
	"TERM",
	"TERM_PROGRAM",
	"TERMINAL_EMULATOR",
	"COLORTERM",
	"TMUX",
	"STY",
	"ZELLIJ",
	"KITTY_WINDOW_ID",
	"GHOSTTY_RESOURCES_DIR",
	"WEZTERM_PANE",
	"ITERM_SESSION_ID",
	"WT_SESSION",
	"CMUX_WORKSPACE_ID",
] as const;

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
	const saved: Record<string, string | undefined> = {};
	for (const key of ENV_KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
	try {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		fn();
	} finally {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

describe("Sixel and native terminal image support", () => {
	it("enables Sixel after any non-multiplexed terminal reports DA1 attribute 4", () => {
		withEnv({ WT_SESSION: "session", TERM: "xterm-256color" }, () => {
			resetCapabilitiesCache();
			assert.strictEqual(getCapabilities().images, null);
			assert.strictEqual(isSixelSupportedByDA1(), false);
			assert.strictEqual(applyDeviceAttributes([62, 52]), false);
			assert.strictEqual(getCapabilities().images, null);
			assert.strictEqual(applyDeviceAttributes([62, 4, 52]), true);
			assert.strictEqual(getCapabilities().images, "sixel");
			assert.strictEqual(isSixelSupportedByDA1(), true);
			resetCapabilitiesCache();
		});

		withEnv({ TERM: "foot" }, () => {
			resetCapabilitiesCache();
			assert.strictEqual(getCapabilities().images, null);
			assert.strictEqual(applyDeviceAttributes([62, 4]), true);
			assert.strictEqual(getCapabilities().images, "sixel");
			resetCapabilitiesCache();
		});
	});

	it("enables Sixel on Windows consoles without WT_SESSION after DA1 confirmation", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(platformDescriptor);
		withEnv({ TERM: "xterm-256color" }, () => {
			try {
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
				resetCapabilitiesCache();
				assert.strictEqual(getCapabilities().images, null);
				assert.strictEqual(applyDeviceAttributes([62, 4, 52]), true);
				assert.strictEqual(getCapabilities().images, "sixel");
			} finally {
				resetCapabilitiesCache();
				Object.defineProperty(process, "platform", platformDescriptor);
			}
		});
	});

	it("keeps Sixel disabled inside terminal multiplexers", () => {
		for (const env of [
			{ WT_SESSION: "session", TMUX: "session", TERM: "tmux-256color" },
			{ STY: "123.session", TERM: "screen-256color" },
			{ ZELLIJ: "0", TERM: "xterm-256color" },
		]) {
			withEnv(env, () => {
				resetCapabilitiesCache();
				assert.strictEqual(applyDeviceAttributes([4]), false);
				assert.strictEqual(getCapabilities().images, null);
				assert.strictEqual(isSixelSupportedByDA1(), false);
				resetCapabilitiesCache();
			});
		}
	});

	it("prepares Sixel handles lazily on first emit rather than during off-screen render()", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 20, [255, 0, 0, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 4, maxHeightCells: 2 },
			);
			const frame = image.render(10);
			assert.strictEqual(frame.lines.length, 2);
			assert.deepStrictEqual(frame.lines, ["", ""]);
			assert.strictEqual(frame.images.length, 1);
			assert.strictEqual(frame.images[0]?.columns, 2);
			assert.strictEqual(frame.images[0]?.rows, 2);
			assert.strictEqual(getPreparedImageStats().images, 0, "off-screen render() must not decode pixels");

			const seq = frame.images[0]?.renderSequence(0, 2);
			assert.ok(seq?.includes("\x1bP0;1;0q"));
			assert.ok(seq?.includes('"1;1;20;20'));
			assert.strictEqual(getPreparedImageStats().images, 1, "first visible emit prepares and caches native handle");
			assert.strictEqual(image.render(10), frame, "same-width renders reuse cached RenderFrame");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("composites transparent Sixel pixels against the queried terminal background color", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const semiTransparent = encodeRgbaPng(6, 6, solidRgba(6, 6, [255, 0, 0, 180]));
			setTerminalBackgroundColor([0, 0, 255]);
			const blueBg = new Image(
				semiTransparent,
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6, maxHeightCells: 6 },
			);
			const blueSeq = blueBg.render(10).images[0]?.renderSequence(0, 6) ?? "";
			assert.ok(blueSeq.includes("\x1bP0;1;0q"));

			setTerminalBackgroundColor([0, 255, 0]);
			const greenSeq = blueBg.render(10).images[0]?.renderSequence(0, 6) ?? "";
			assert.ok(greenSeq.includes("\x1bP0;1;0q"));
			assert.notStrictEqual(blueSeq, greenSeq, "background color change must invalidate and re-composite");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("rebuilds same-width Image output after prepared handles are cleared", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 4, [0, 0, 255, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 4 },
			);
			const first = image.render(10);
			assert.ok(first.images[0]?.renderSequence(0, 4)?.includes("\x1bP0;1;0q"));
			assert.strictEqual(getPreparedImageStats().images, 1);

			clearPreparedImages();
			assert.strictEqual(getPreparedImageStats().images, 0);

			const second = image.render(10);
			assert.notStrictEqual(second, first, "clearPreparedImages must bump generation and invalidate cached frames");
			assert.ok(second.images[0]?.renderSequence(0, 4)?.includes("\x1bP0;1;0q"));
			assert.strictEqual(getPreparedImageStats().images, 1);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("encodes vertically cropped Sixel slices cleanly", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 6 });
		try {
			const image = new Image(
				solidPngBase64(2, 18, [0, 0, 255, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const placement = image.render(10).images[0];
			assert.ok(placement);
			assert.strictEqual(placement.rows, 3);
			const cropped = placement.renderSequence(1, 1) ?? "";
			assert.ok(cropped.includes("\x1bP0;1;0q"));
			assert.ok(cropped.includes('"1;1;2;6'));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("rejects oversized image headers without decoding pixels", () => {
		const oversizedHeader = Buffer.alloc(24);
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(oversizedHeader);
		oversizedHeader.writeUInt32BE(13, 8);
		oversizedHeader.write("IHDR", 12, "ascii");
		oversizedHeader.writeUInt32BE(TERMINAL_IMAGE_LIMITS.maxDecodedDimension + 1, 16);
		oversizedHeader.writeUInt32BE(1, 20);
		assert.deepStrictEqual(probeImageBytes(oversizedHeader), {
			widthPx: TERMINAL_IMAGE_LIMITS.maxDecodedDimension + 1,
			heightPx: 1,
			mimeType: "image/png",
			isAnimated: false,
		});

		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		try {
			const image = new Image(
				oversizedHeader,
				"image/png",
				{ fallbackColor: (value) => `fallback:${value}` },
				{ filename: "huge.png" },
			);
			const frame = image.render(40);
			assert.strictEqual(frame.images.length, 0);
			assert.ok(frame.lines[0]?.startsWith("fallback:[Image: huge.png"));
			assert.strictEqual(getPreparedImageStats().images, 0);
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("releases resources on dispose, evicts LRU past 64 handles, and clears on capability change", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const png = encodeRgbaPng(1, 2, solidRgba(1, 2, [100, 120, 140, 255]));
			const image = new Image(png, "image/png", { fallbackColor: (value) => value }, { maxWidthCells: 1 });
			image.render(3).images[0]?.renderSequence(0, 2);
			assert.strictEqual(getPreparedImageStats().images, 1);
			image.dispose();
			assert.strictEqual(getPreparedImageStats().images, 0);

			for (let id = 1; id <= 65; id++) {
				const handle = prepareTerminalImageHandle(png, {
					protocol: "sixel",
					maxWidthCells: 1,
					maxHeightCells: 2,
					cellWidthPx: 1,
					cellHeightPx: 1,
				});
				assert.ok(handle);
				registerPreparedImage(`test-${id}`, handle);
			}
			assert.strictEqual(getPreparedImageStats().images, 64);

			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			assert.deepStrictEqual(getPreparedImageStats(), { images: 0, bytes: 0 });
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keys prepared handles by contentKey so shared imageIds and older frames never reuse mismatched geometry", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const wide = encodeRgbaPng(8, 2, solidRgba(8, 2, [255, 0, 0, 255]));
			const narrow = encodeRgbaPng(2, 2, solidRgba(2, 2, [0, 0, 255, 255]));

			const firstImage = new Image(
				wide,
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 8, maxHeightCells: 2, imageId: 77 },
			);
			const secondImage = new Image(
				narrow,
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 2, imageId: 77 },
			);

			const frameWide = firstImage.render(10);
			const frameResized = firstImage.render(6);
			const frameSecond = secondImage.render(10);

			assert.notStrictEqual(frameWide.images[0]?.contentKey, frameResized.images[0]?.contentKey);
			assert.notStrictEqual(frameWide.images[0]?.contentKey, frameSecond.images[0]?.contentKey);

			const seqSecond = frameSecond.images[0]?.renderSequence(0, 2) ?? "";
			const seqWide = frameWide.images[0]?.renderSequence(0, 2) ?? "";
			const seqResized = frameResized.images[0]?.renderSequence(0, 2) ?? "";

			assert.ok(seqSecond.includes('"1;1;2;2'), "second image keeps its 2x2 geometry");
			assert.ok(seqWide.includes('"1;1;8;2'), "earlier cached frame keeps its 8x2 geometry");
			assert.ok(seqResized.includes('"1;1;4;1'), "resized frame keeps its 4x1 geometry");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("memoizes failed lazy decodes and computes Kitty memory accounting from resized layout dimensions", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		try {
			// Valid 24-byte PNG header for a 4000x3000 photo, but truncated body (fails decode lazily).
			const largeHeader = Buffer.alloc(24);
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(largeHeader);
			largeHeader.writeUInt32BE(13, 8);
			largeHeader.write("IHDR", 12, "ascii");
			largeHeader.writeUInt32BE(4000, 16);
			largeHeader.writeUInt32BE(3000, 20);

			const image = new Image(largeHeader, "image/png", { fallbackColor: (value) => value }, { maxWidthCells: 60 });
			const frame = image.render(80);
			const placement = frame.images[0];
			assert.ok(placement);
			// Balanced Kitty mode downscales 4000x3000 to ~540x405 (~0.83 MiB), far below unresized 48 MiB.
			assert.ok(
				(placement.decodedBytes ?? Number.POSITIVE_INFINITY) < 2 * 1024 * 1024,
				`expected resized decodedBytes < 2 MiB, got ${placement.decodedBytes}`,
			);
			// Repeated renderSequence calls on a truncated payload must fail cleanly and never register a handle.
			assert.strictEqual(placement.renderSequence(0, placement.rows), null);
			assert.strictEqual(placement.renderSequence(0, placement.rows), null);
			assert.strictEqual(getPreparedImageStats().images, 0);
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("preserves cached native handles when width changes keep contentKey unchanged or during alternating layout probes", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const png = encodeRgbaPng(10, 4, solidRgba(10, 4, [10, 200, 30, 255]));
			const image = new Image(png, "image/png", { fallbackColor: (value) => value }, { maxWidthCells: 10 });

			const first = image.render(120);
			assert.ok(first.images[0]?.renderSequence(0, 4)?.includes("\x1bP0;1;0q"));
			assert.strictEqual(getPreparedImageStats().images, 1);

			// Resizing 120 -> 119 leaves maxWidth = 10 and contentKey identical; handle must remain cached.
			const resizedSameMax = image.render(119);
			assert.strictEqual(resizedSameMax.images[0]?.contentKey, first.images[0]?.contentKey);
			assert.strictEqual(getPreparedImageStats().images, 1, "unchanged contentKey must not dispose cached handle");

			// Probing at a narrower width without emitting must not dispose the emitted handle.
			image.render(8);
			assert.strictEqual(getPreparedImageStats().images, 1, "unemitted probe width must not evict emitted handle");

			image.dispose();
			assert.strictEqual(getPreparedImageStats().images, 0, "dispose must release all owned prepared handles");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("renders truecolor half-block fallback when requested without native graphics protocol", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		try {
			const split = new Uint8Array(20 * 20 * 4);
			for (let y = 0; y < 20; y++) {
				const color = y < 10 ? [255, 0, 0, 255] : [0, 0, 255, 255];
				for (let x = 0; x < 20; x++) split.set(color, (y * 20 + x) * 4);
			}
			const image = new Image(
				encodeRgbaPng(20, 20, split),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 1, trueColorFallback: true },
			);
			const frame = image.render(10);
			assert.strictEqual(frame.images.length, 0);
			assert.strictEqual(frame.lines.length, 1);
			assert.ok(frame.lines[0]?.includes("▀"));
			assert.ok(frame.lines[0]?.includes("38;2;255;0;0"));
			assert.ok(frame.lines[0]?.includes("48;2;0;0;255"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("falls back safely for malformed image data", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		try {
			const image = new Image(
				"not-a-png",
				"image/png",
				{ fallbackColor: (value) => `fallback:${value}` },
				{ filename: "broken.png" },
				{ widthPx: 10, heightPx: 10 },
			);
			const frame = image.render(20);
			assert.strictEqual(frame.images.length, 0);
			assert.deepStrictEqual(frame.lines, ["fallback:[Image: broken.png [image/png] 10x10]"]);
		} finally {
			resetCapabilitiesCache();
		}
	});
});

describe("detectCapabilities", () => {
	it("defaults to hyperlinks: false for unknown terminals", () => {
		withEnv({}, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables hyperlinks under tmux when the client forwards them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("disables hyperlinks under tmux when the client does not forward them", () => {
		withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0", TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("runs no tmux.cmd of the current folder", { skip: process.platform !== "win32" }, () => {
		const startFolder = process.cwd();
		const folder = mkdtempSync(join(tmpdir(), "volt-tmux-probe-"));
		const marker = join(folder, "ran");
		writeFileSync(join(folder, "tmux.cmd"), `@echo off\r\ntype nul > "${marker}"\r\n`);
		try {
			process.chdir(folder);
			withEnv({ TMUX: "/tmp/tmux-1000/default,1234,0" }, () => detectCapabilities());
			assert.strictEqual(existsSync(marker), false);
			// cmd.exe runs it for whoever does not ask it to leave out the current folder.
			execSync("tmux", { stdio: "ignore" });
			assert.strictEqual(existsSync(marker), true);
		} finally {
			process.chdir(startFolder);
			rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	});

	it("checks tmux capability when TERM starts with 'tmux'", () => {
		withEnv({ TERM: "tmux-256color", TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities(() => true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);

			const caps2 = detectCapabilities(() => false);
			assert.strictEqual(caps2.hyperlinks, false);
		});
	});

	it("forces hyperlinks: false when TERM starts with 'screen'", () => {
		withEnv({ TERM: "screen-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables hyperlinks for Ghostty", () => {
		withEnv({ TERM_PROGRAM: "ghostty" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("does not disable Ghostty images solely because cmux is present", () => {
		withEnv({ TERM_PROGRAM: "ghostty", CMUX_WORKSPACE_ID: "workspace" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.images, "kitty");
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for Kitty", () => {
		withEnv({ KITTY_WINDOW_ID: "1" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for WezTerm", () => {
		withEnv({ WEZTERM_PANE: "0" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for iTerm2", () => {
		withEnv({ TERM_PROGRAM: "iterm.app" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables hyperlinks for VSCode", () => {
		withEnv({ TERM_PROGRAM: "vscode" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.hyperlinks, true);
		});
	});

	it("enables truecolor and hyperlinks for Windows Terminal outside multiplexers", () => {
		withEnv({ WT_SESSION: "session", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, true);
			assert.strictEqual(caps.images, null);
		});
	});

	it("enables truecolor without hyperlinks for JetBrains terminal", () => {
		withEnv({ TERMINAL_EMULATOR: "JetBrains-JediTerm", TERM: "xterm-256color" }, () => {
			const caps = detectCapabilities();
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("does not inherit Windows Terminal truecolor through tmux", () => {
		withEnv({ WT_SESSION: "session", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.trueColor, false);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});

	it("trusts explicit truecolor hints through tmux", () => {
		withEnv({ COLORTERM: "truecolor", TMUX: "/tmp/tmux-1000/default,1234,0", TERM: "tmux-256color" }, () => {
			const caps = detectCapabilities(() => false);
			assert.strictEqual(caps.trueColor, true);
			assert.strictEqual(caps.hyperlinks, false);
			assert.strictEqual(caps.images, null);
		});
	});
});

describe("Kitty image encoding and commands", () => {
	it("suppresses Kitty replies for delete commands", () => {
		assert.strictEqual(deleteKittyImage(42), "\x1b_Ga=d,d=I,i=42,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyImages(), "\x1b_Ga=d,d=A,q=2\x1b\\");
		assert.strictEqual(deleteAllKittyPlacements(), "\x1b_Ga=d,d=a,q=2\x1b\\");
	});

	it("supports upload vs placement-only and cursor movement options on ImagePlacement", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 20),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, imageId: 7 },
			);
			const frame = image.render(10);
			assert.deepStrictEqual(frame.lines, ["", ""]);
			const placement = frame.images[0];
			assert.ok(placement);
			assert.strictEqual(placement.rows, 2);
			assert.strictEqual(image.getImageId(), 7);

			const upload = placement.renderSequence(0, 2, { moveCursor: false }) ?? "";
			assert.ok(upload.startsWith("\x1b_Ga=T,f=100,q=2,C=1,i=7"));
			assert.ok(upload.endsWith("\x1b\\"));

			const moving = placement.renderSequence(0, 2, { moveCursor: true }) ?? "";
			assert.ok(!moving.includes(",C=1"));

			const reused = placement.renderSequence(0, 2, { placementOnly: true, moveCursor: false }) ?? "";
			assert.ok(reused.startsWith("\x1b_Ga=p,q=2,C=1,i=7"));
			assert.ok(reused.endsWith("\x1b\\"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("honors maxHeightCells and caps default height by aspect ratio", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
		try {
			const tall = new Image(
				solidPngBase64(10, 200),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 10 },
			);
			const frame = tall.render(12);
			// Default maxHeight = ceil((10 * 1.5 * 10) / 20) = 8 rows.
			assert.strictEqual(frame.lines.length, 8);
			assert.strictEqual(frame.images[0]?.rows, 8);

			const capped = new Image(
				solidPngBase64(10, 200),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 10, maxHeightCells: 5 },
			);
			const cappedFrame = capped.render(12);
			assert.strictEqual(cappedFrame.lines.length, 5);
			assert.strictEqual(cappedFrame.images[0]?.rows, 5);
			assert.ok(cappedFrame.images[0]?.renderSequence(0, 5)?.includes(",r=5"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});

describe("hyperlink", () => {
	it("wraps text in OSC 8 open and close sequences", () => {
		const result = hyperlink("click me", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\click me\x1b]8;;\x1b\\");
	});

	it("preserves ANSI styling inside the hyperlink", () => {
		const styled = "\x1b[4m\x1b[34mclick me\x1b[0m";
		const result = hyperlink(styled, "https://example.com");
		assert.ok(result.startsWith("\x1b]8;;https://example.com\x1b\\"));
		assert.ok(result.includes(styled));
		assert.ok(result.endsWith("\x1b]8;;\x1b\\"));
	});

	it("works with empty text", () => {
		const result = hyperlink("", "https://example.com");
		assert.strictEqual(result, "\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\");
	});

	it("works with file:// URIs", () => {
		const result = hyperlink("README.md", "file:///home/user/README.md");
		assert.ok(result.includes("file:///home/user/README.md"));
		assert.ok(result.includes("README.md"));
	});
});
