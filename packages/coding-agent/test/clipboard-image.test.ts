import type { SpawnSyncReturns } from "child_process";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => {
	return {
		spawnSync: vi.fn<(command: string, args: string[], options: unknown) => SpawnSyncReturns<Buffer>>(),
		readClipboardImages: vi.fn<() => Promise<string[]>>(),
	};
});

vi.mock("child_process", () => {
	return {
		spawnSync: mocks.spawnSync,
	};
});

vi.mock("clipboard-image", () => {
	return {
		readClipboardImages: mocks.readClipboardImages,
	};
});

function spawnOk(stdout: Buffer): SpawnSyncReturns<Buffer> {
	return {
		pid: 123,
		output: [Buffer.alloc(0), stdout, Buffer.alloc(0)],
		stdout,
		stderr: Buffer.alloc(0),
		status: 0,
		signal: null,
	};
}

function spawnError(error: Error): SpawnSyncReturns<Buffer> {
	return {
		pid: 123,
		output: [Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)],
		stdout: Buffer.alloc(0),
		stderr: Buffer.alloc(0),
		status: null,
		signal: null,
		error,
	};
}

describe("readClipboardImage", () => {
	beforeEach(() => {
		vi.resetModules();
		mocks.spawnSync.mockReset();
		mocks.readClipboardImages.mockReset();
	});

	test("Wayland: uses wl-paste", async () => {
		mocks.spawnSync.mockImplementation((command, args, _options) => {
			if (command === "wl-paste" && args[0] === "--list-types") {
				return spawnOk(Buffer.from("text/plain\nimage/png\n", "utf-8"));
			}
			if (command === "wl-paste" && args[0] === "--type") {
				return spawnOk(Buffer.from([1, 2, 3]));
			}
			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { WAYLAND_DISPLAY: "1" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([1, 2, 3]);
	});

	test("Wayland: falls back to xclip when wl-paste is missing", async () => {
		const enoent = new Error("spawn ENOENT");
		(enoent as { code?: string }).code = "ENOENT";

		mocks.spawnSync.mockImplementation((command, args, _options) => {
			if (command === "wl-paste") {
				return spawnError(enoent);
			}

			if (command === "xclip" && args.includes("TARGETS")) {
				return spawnOk(Buffer.from("image/png\n", "utf-8"));
			}

			if (command === "xclip" && args.includes("image/png")) {
				return spawnOk(Buffer.from([9, 8]));
			}

			return spawnOk(Buffer.alloc(0));
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([9, 8]);
	});

	test("WSL: passes PowerShell path directly instead of through a custom env var", async () => {
		let tmpFile: string | undefined;
		mocks.spawnSync.mockImplementation((command, args, options) => {
			if (command === "wl-paste" || command === "xclip") {
				return spawnOk(Buffer.alloc(0));
			}

			if (command === "wslpath") {
				tmpFile = args[1];
				return spawnOk(Buffer.from("C:\\Users\\O'Hare\\clip.png\n", "utf-8"));
			}

			// By its full path when the tests run on Windows.
			if (/(?:^|\\)powershell\.exe$/i.test(command)) {
				const spawnOptions = options as { env?: NodeJS.ProcessEnv; windowsHide?: boolean };
				// It inherits Volt's own environment.
				expect(spawnOptions.env).toBeUndefined();
				expect(spawnOptions.windowsHide).toBe(true);
				expect(args[0]).toBe("-NoProfile");
				expect(args[1]).toBe("-NonInteractive");
				expect(args[2]).toBe("-Command");
				expect(args[3]).toContain("$path = 'C:\\Users\\O''Hare\\clip.png'");
				if (!tmpFile) {
					throw new Error("wslpath should be called before powershell.exe");
				}
				writeFileSync(tmpFile, Buffer.from([4, 5, 6]));
				return spawnOk(Buffer.from("ok:png\n", "utf-8"));
			}

			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([4, 5, 6]);
	});

	test("X11: uses xclip", async () => {
		mocks.spawnSync.mockImplementation((command, args) => {
			if (command === "xclip" && args.includes("TARGETS")) {
				return spawnOk(Buffer.from("image/png\n", "utf-8"));
			}
			if (command === "xclip" && args.includes("image/png")) {
				return spawnOk(Buffer.from([7]));
			}
			throw new Error(`Unexpected spawnSync call: ${command} ${args.join(" ")}`);
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: { DISPLAY: ":0" } });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([7]);
	});

	test("Linux: returns null when clipboard tools have no image", async () => {
		mocks.spawnSync.mockImplementation(() => spawnOk(Buffer.alloc(0)));

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "linux", env: {} });
		expect(result).toBeNull();
	});

	test("macOS: reads the first PNG and removes the package temporary directory", async () => {
		const directory = mkdtempSync(join(tmpdir(), "volt-clipboard-image-test-"));
		const imagePath = join(directory, "clipboard-image-0.png");
		writeFileSync(imagePath, Buffer.from([1, 3, 5]));
		mocks.readClipboardImages.mockResolvedValue([imagePath]);

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "darwin", env: {} });
		expect(Array.from(result?.bytes ?? [])).toEqual([1, 3, 5]);
		expect(result?.mimeType).toBe("image/png");
		expect(existsSync(directory)).toBe(false);
	});

	test("Windows: uses native reader without spawning PowerShell when available", async () => {
		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({
			platform: "win32",
			env: {},
			nativeWindowsReader: async () => ({ bytes: new Uint8Array([8, 6, 7]), mimeType: "image/png" }),
		});
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Array.from(result?.bytes ?? [])).toEqual([8, 6, 7]);
		expect(mocks.spawnSync).not.toHaveBeenCalled();
	});

	test("Windows: returns null without PowerShell fallback when native reader reports empty clipboard", async () => {
		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({
			platform: "win32",
			env: {},
			nativeWindowsReader: async () => null,
		});
		expect(result).toBeNull();
		expect(mocks.spawnSync).not.toHaveBeenCalled();
	});

	test("Windows: falls back to PowerShell when native reader throws", async () => {
		let tmpFile: string | undefined;
		mocks.spawnSync.mockImplementation((_command, args) => {
			const match = args[3]?.match(/\$path = '([^']+)'/);
			tmpFile = match?.[1];
			if (!tmpFile) throw new Error("PowerShell output path was not present");
			writeFileSync(tmpFile, Buffer.from([1, 2, 3]));
			return spawnOk(Buffer.from("ok:png\n", "utf-8"));
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({
			platform: "win32",
			env: {},
			nativeWindowsReader: async () => {
				throw new Error("native failure");
			},
		});
		expect(Array.from(result?.bytes ?? [])).toEqual([1, 2, 3]);
		expect(result?.mimeType).toBe("image/png");
		expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
	});

	test("Windows: reads PNG via PowerShell fallback without WSL path translation", async () => {
		let tmpFile: string | undefined;
		mocks.spawnSync.mockImplementation((command, args, options) => {
			// On Windows by its full path, never by a name the current folder could answer to.
			expect(command).toMatch(process.platform === "win32" ? /^[A-Z]:\\.*\\powershell\.exe$/i : /^powershell\.exe$/);
			expect((options as { windowsHide?: boolean }).windowsHide).toBe(true);
			expect(args[1]).toBe("-NonInteractive");
			expect(args[3]).toContain("$path = '");
			const match = args[3]?.match(/\$path = '([^']+)'/);
			tmpFile = match?.[1];
			if (!tmpFile) {
				throw new Error("PowerShell output path was not present");
			}
			writeFileSync(tmpFile, Buffer.from([2, 4, 6]));
			return spawnOk(Buffer.from("ok:png\n", "utf-8"));
		});

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "win32", env: {}, nativeWindowsReader: null });
		expect(Array.from(result?.bytes ?? [])).toEqual([2, 4, 6]);
		expect(result?.mimeType).toBe("image/png");
		expect(mocks.spawnSync).toHaveBeenCalledTimes(1);
	});

	test("Windows: falls back to copied FileDrop image files and skips non-images", async () => {
		const directory = mkdtempSync(join(tmpdir(), "volt-clipboard-filedrop-"));
		const textFile = join(directory, "notes.txt");
		const pngFile = join(directory, "shot.png");
		const pngBytes = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==",
			"base64",
		);
		writeFileSync(textFile, "hello");
		writeFileSync(pngFile, pngBytes);

		mocks.spawnSync.mockImplementation(() => spawnOk(Buffer.from(`file:${textFile}\nfile:${pngFile}\n`, "utf-8")));

		const { readClipboardImage } = await import("../src/utils/clipboard-image.ts");
		const result = await readClipboardImage({ platform: "win32", env: {}, nativeWindowsReader: null });
		expect(result).not.toBeNull();
		expect(result?.mimeType).toBe("image/png");
		expect(Buffer.from(result!.bytes)).toEqual(pngBytes);
	});
});
