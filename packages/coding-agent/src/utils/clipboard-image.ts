import { spawnSync } from "child_process";
import { readClipboardImages } from "clipboard-image";
import { randomUUID } from "crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { windowsPowerShellEnvironment } from "../daemon/windows-powershell.ts";
import { programPath } from "./find-program.ts";
import { convertImageBytesToPng } from "./image-convert.ts";
import { detectSupportedImageMimeTypeFromFileSync } from "./mime.ts";
import { loadVoltImage } from "./volt-image.ts";

export type ClipboardImage = {
	bytes: Uint8Array;
	mimeType: string;
};

const SUPPORTED_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const DEFAULT_LIST_TIMEOUT_MS = 1000;
const DEFAULT_READ_TIMEOUT_MS = 3000;
const DEFAULT_POWERSHELL_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BUFFER_BYTES = 50 * 1024 * 1024;

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

function baseMimeType(mimeType: string): string {
	return mimeType.split(";")[0]?.trim().toLowerCase() ?? mimeType.toLowerCase();
}

export function extensionForImageMimeType(mimeType: string): string | null {
	switch (baseMimeType(mimeType)) {
		case "image/png":
			return "png";
		case "image/jpeg":
			return "jpg";
		case "image/webp":
			return "webp";
		case "image/gif":
			return "gif";
		default:
			return null;
	}
}

function selectPreferredImageMimeType(mimeTypes: string[]): string | null {
	const normalized = mimeTypes
		.map((t) => t.trim())
		.filter(Boolean)
		.map((t) => ({ raw: t, base: baseMimeType(t) }));

	for (const preferred of SUPPORTED_IMAGE_MIME_TYPES) {
		const match = normalized.find((t) => t.base === preferred);
		if (match) {
			return match.raw;
		}
	}

	const anyImage = normalized.find((t) => t.base.startsWith("image/"));
	return anyImage?.raw ?? null;
}

function isSupportedImageMimeType(mimeType: string): boolean {
	const base = baseMimeType(mimeType);
	return SUPPORTED_IMAGE_MIME_TYPES.some((t) => t === base);
}

function runCommand(
	command: string,
	args: string[],
	options?: { timeoutMs?: number; maxBufferBytes?: number; env?: NodeJS.ProcessEnv },
): { stdout: Buffer; ok: boolean } {
	const timeoutMs = options?.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
	const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

	const result = spawnSync(command, args, {
		timeout: timeoutMs,
		maxBuffer: maxBufferBytes,
		env: options?.env,
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"],
	});

	if (result.error) {
		return { ok: false, stdout: Buffer.alloc(0) };
	}

	if (result.status !== 0) {
		return { ok: false, stdout: Buffer.alloc(0) };
	}

	const stdout = Buffer.isBuffer(result.stdout)
		? result.stdout
		: Buffer.from(result.stdout ?? "", typeof result.stdout === "string" ? "utf-8" : undefined);

	return { ok: true, stdout };
}

function readClipboardImageViaWlPaste(): ClipboardImage | null {
	const list = runCommand("wl-paste", ["--list-types"], { timeoutMs: DEFAULT_LIST_TIMEOUT_MS });
	if (!list.ok) {
		return null;
	}

	const types = list.stdout
		.toString("utf-8")
		.split(/\r?\n/)
		.map((t) => t.trim())
		.filter(Boolean);

	const selectedType = selectPreferredImageMimeType(types);
	if (!selectedType) {
		return null;
	}

	const data = runCommand("wl-paste", ["--type", selectedType, "--no-newline"]);
	if (!data.ok || data.stdout.length === 0) {
		return null;
	}

	return { bytes: data.stdout, mimeType: baseMimeType(selectedType) };
}

function isWSL(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env.WSL_DISTRO_NAME || env.WSLENV) {
		return true;
	}

	try {
		const release = readFileSync("/proc/version", "utf-8");
		return /microsoft|wsl/i.test(release);
	} catch {
		return false;
	}
}

/**
 * Read the Windows clipboard through PowerShell. On WSL, translate the temporary
 * path first because PowerShell cannot write to the Linux path directly.
 */
function readClipboardImageViaPowerShell(wsl: boolean): ClipboardImage | null {
	const tempDirectory = mkdtempSync(join(tmpdir(), "volt-clip-"));
	chmodSync(tempDirectory, 0o700);
	const tmpFile = join(tempDirectory, `${randomUUID()}.png`);

	try {
		let winPath = tmpFile;
		if (wsl) {
			const winPathResult = runCommand("wslpath", ["-w", tmpFile], { timeoutMs: DEFAULT_LIST_TIMEOUT_MS });
			if (!winPathResult.ok) {
				return null;
			}
			winPath = winPathResult.stdout.toString("utf-8").trim();
		}
		if (!winPath) {
			return null;
		}

		const psQuotedWinPath = winPath.replaceAll("'", "''");
		const psScript = [
			"Add-Type -AssemblyName System.Windows.Forms",
			"Add-Type -AssemblyName System.Drawing",
			`$path = '${psQuotedWinPath}'`,
			"$png = [System.Windows.Forms.Clipboard]::GetData('PNG')",
			"$pngBytes = if ($png -is [System.IO.MemoryStream]) { $png.ToArray() } elseif ($png -is [byte[]]) { $png } else { $null }",
			"if ($pngBytes -and $pngBytes.Length -ge 8 -and $pngBytes[0] -eq 0x89 -and $pngBytes[1] -eq 0x50 -and $pngBytes[2] -eq 0x4E -and $pngBytes[3] -eq 0x47) { [System.IO.File]::WriteAllBytes($path, $pngBytes); Write-Output 'ok:png' } else { $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($img) { try { $img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'ok:png' } finally { $img.Dispose() } } elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { $files = [System.Windows.Forms.Clipboard]::GetFileDropList() | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 16; if ($files) { foreach ($f in $files) { Write-Output ('file:' + $f) } } else { Write-Output 'empty' } } else { Write-Output 'empty' } }",
		].join("; ");

		const result = runCommand(
			programPath("powershell.exe"),
			["-NoProfile", "-NonInteractive", "-Command", psScript],
			{
				timeoutMs: DEFAULT_POWERSHELL_TIMEOUT_MS,
				env: wsl ? undefined : windowsPowerShellEnvironment(),
			},
		);
		if (!result.ok) {
			return null;
		}

		const lines = result.stdout
			.toString("utf-8")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		const firstLine = lines[0];
		if (!firstLine || firstLine === "empty") {
			return null;
		}

		if (firstLine === "ok" || firstLine === "ok:png") {
			const bytes = readFileSync(tmpFile);
			if (bytes.length === 0) {
				return null;
			}
			return { bytes: new Uint8Array(bytes), mimeType: "image/png" };
		}

		for (const line of lines) {
			if (!line.startsWith("file:")) continue;
			let filePath = line.slice("file:".length);
			if (!filePath) continue;
			if (wsl) {
				const linuxPath = runCommand("wslpath", ["-u", filePath], { timeoutMs: DEFAULT_LIST_TIMEOUT_MS });
				if (!linuxPath.ok) continue;
				filePath = linuxPath.stdout.toString("utf-8").trim();
				if (!filePath) continue;
			}
			try {
				const mimeType = detectSupportedImageMimeTypeFromFileSync(filePath);
				if (!mimeType) continue;
				const bytes = readFileSync(filePath);
				if (bytes.length === 0) continue;
				return { bytes: new Uint8Array(bytes), mimeType };
			} catch {
				// Try next file drop candidate.
			}
		}

		return null;
	} catch {
		return null;
	} finally {
		rmSync(tempDirectory, { recursive: true, force: true });
	}
}

async function readClipboardImageViaMacOS(): Promise<ClipboardImage | null> {
	let imagePaths: string[] = [];
	try {
		imagePaths = await readClipboardImages();
		const firstImagePath = imagePaths[0];
		if (!firstImagePath) {
			return null;
		}

		const bytes = readFileSync(firstImagePath);
		if (bytes.length === 0) {
			return null;
		}

		return { bytes: new Uint8Array(bytes), mimeType: "image/png" };
	} catch {
		return null;
	} finally {
		const firstImagePath = imagePaths[0];
		if (firstImagePath) {
			rmSync(dirname(firstImagePath), { recursive: true, force: true });
		}
	}
}

function readClipboardImageViaXclip(): ClipboardImage | null {
	const targets = runCommand("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], {
		timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
	});

	let candidateTypes: string[] = [];
	if (targets.ok) {
		candidateTypes = targets.stdout
			.toString("utf-8")
			.split(/\r?\n/)
			.map((t) => t.trim())
			.filter(Boolean);
	}

	const preferred = candidateTypes.length > 0 ? selectPreferredImageMimeType(candidateTypes) : null;
	const tryTypes = preferred ? [preferred, ...SUPPORTED_IMAGE_MIME_TYPES] : [...SUPPORTED_IMAGE_MIME_TYPES];

	for (const mimeType of tryTypes) {
		const data = runCommand("xclip", ["-selection", "clipboard", "-t", mimeType, "-o"]);
		if (data.ok && data.stdout.length > 0) {
			return { bytes: data.stdout, mimeType: baseMimeType(mimeType) };
		}
	}

	return null;
}

async function readClipboardImageOnWindows(
	nativeWindowsReader?: (() => Promise<ClipboardImage | null>) | null,
): Promise<ClipboardImage | null> {
	if (nativeWindowsReader !== null) {
		const voltImage = nativeWindowsReader === undefined && process.platform === "win32" ? loadVoltImage() : null;
		const readNative =
			nativeWindowsReader ?? (voltImage?.readClipboardImage ? () => voltImage.readClipboardImage!() : undefined);
		if (readNative) {
			try {
				const nativeImage = await readNative();
				if (!nativeImage || nativeImage.bytes.length === 0) {
					return null;
				}
				return {
					bytes: new Uint8Array(nativeImage.bytes),
					mimeType: nativeImage.mimeType,
				};
			} catch {
				// Fall back to PowerShell if the native reader fails unexpectedly.
			}
		}
	}

	return readClipboardImageViaPowerShell(false);
}

export async function readClipboardImage(options?: {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	nativeWindowsReader?: (() => Promise<ClipboardImage | null>) | null;
}): Promise<ClipboardImage | null> {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;

	if (env.TERMUX_VERSION) {
		return null;
	}

	let image: ClipboardImage | null = null;

	if (platform === "linux") {
		const wsl = isWSL(env);
		const wayland = isWaylandSession(env);

		if (wayland || wsl) {
			image = readClipboardImageViaWlPaste();
		}

		if (!image) {
			image = readClipboardImageViaXclip();
		}

		if (!image && wsl) {
			image = readClipboardImageViaPowerShell(true);
		}
	} else if (platform === "darwin") {
		image = await readClipboardImageViaMacOS();
	} else if (platform === "win32") {
		image = await readClipboardImageOnWindows(options?.nativeWindowsReader);
	}

	if (!image) {
		return null;
	}

	// Convert unsupported formats (e.g., BMP from WSLg) to PNG
	if (!isSupportedImageMimeType(image.mimeType)) {
		const pngBytes = await convertImageBytesToPng(image.bytes);
		if (!pngBytes) {
			return null;
		}
		return { bytes: pngBytes, mimeType: "image/png" };
	}

	return image;
}
