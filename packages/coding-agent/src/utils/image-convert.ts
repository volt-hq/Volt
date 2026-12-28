import { loadVoltImage } from "./volt-image.ts";

/** Whether the native `@hansjm10/volt-image` codec is available in this installation. */
export function isImageCodecAvailable(): boolean {
	return loadVoltImage() !== null;
}

/**
 * Decode any supported image format (PNG, JPEG, GIF, WebP, BMP) and re-encode as PNG
 * off the main thread via `@hansjm10/volt-image`.
 */
export async function convertImageBytesToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
	if (bytes.byteLength === 0) return null;
	try {
		const voltImage = loadVoltImage();
		if (!voltImage) return null;
		const pngBuffer = await voltImage.convertToPng(bytes);
		return pngBuffer ?? null;
	} catch {
		return null;
	}
}

/**
 * Convert image to PNG format for terminal display.
 * Kitty graphics protocol requires PNG format (f=100).
 */
export async function convertToPng(
	base64Data: string,
	mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
	// Already PNG, no conversion needed
	if (mimeType === "image/png") {
		return { data: base64Data, mimeType };
	}

	const bytes = new Uint8Array(Buffer.from(base64Data, "base64"));
	const pngBuffer = await convertImageBytesToPng(bytes);
	if (!pngBuffer) return null;
	return {
		data: Buffer.from(pngBuffer).toString("base64"),
		mimeType: "image/png",
	};
}
