import { readFile } from "node:fs/promises";
import type { ImageContent } from "@hansjm10/volt-ai";
import { type Static, Type } from "typebox";
import { type ResizedImage, resizeImage } from "../../utils/image-resize.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { resolveReadPathAsync, type ToolPathShell } from "./path-utils.ts";
import { oneLine } from "./present-utils.ts";
import { presentDisplayImage } from "./presenters.ts";

const MAX_IMAGES = 5;
/** Most base64 one image takes. A phone fetches each image in one frame, which holds 4 MiB. */
const MAX_IMAGE_BASE64_BYTES = 3 * 1024 * 1024;

const displayImageSchema = Type.Object({
	paths: Type.Array(
		Type.String({
			description: "Path to a local image: relative to the working directory, absolute, or $VOLT_SCRATCH_DIR/file",
		}),
		{ description: `The images to show, in order (1 to ${MAX_IMAGES})`, minItems: 1, maxItems: MAX_IMAGES },
	),
	caption: Type.Optional(Type.String({ description: "Short caption shown to the user with the images" })),
});

export type DisplayImageToolInput = Static<typeof displayImageSchema>;

export interface DisplayImageToolOptions {
	/** The bash tool's shell, whose POSIX absolute paths this tool resolves the same way (see `ToolPathShell`). Default: the default shell */
	shellPath?: string;
}

function assertNotAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/** The image at `path`, within the size every client can fetch; throws why it cannot be shown. */
async function loadImage(
	path: string,
	cwd: string,
	shell: ToolPathShell,
	signal: AbortSignal | undefined,
): Promise<ResizedImage> {
	const absolutePath = await resolveReadPathAsync(path, cwd, shell);
	assertNotAborted(signal);
	const mimeType = await detectSupportedImageMimeTypeFromFile(absolutePath);
	assertNotAborted(signal);
	if (!mimeType) throw new Error("not a PNG, JPEG, GIF, or WebP image (animated PNG is not supported)");
	const buffer = await readFile(absolutePath);
	assertNotAborted(signal);
	const image = await resizeImage(buffer, mimeType, { maxBytes: MAX_IMAGE_BASE64_BYTES });
	assertNotAborted(signal);
	if (!image) {
		throw new Error(
			mimeType === "image/webp"
				? "the WebP is invalid or too large, and Volt cannot resize WebP; convert it to PNG or JPEG"
				: "the image could not be decoded or made small enough",
		);
	}
	return image;
}

function describeImage(path: string, image: ResizedImage, caption: string): string {
	const original = `${image.originalWidth}x${image.originalHeight}`;
	const shown = `${image.width}x${image.height}`;
	return `${path} (${original}${shown === original ? "" : `, shown at ${shown}`})${caption && `: ${caption}`}`;
}

export function createDisplayImageToolDefinition(
	cwd: string,
	options?: DisplayImageToolOptions,
): ToolDefinition<typeof displayImageSchema, undefined> {
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "display_image",
		label: "display_image",
		description: `Show the user 1 to ${MAX_IMAGES} local images (PNG, JPEG, GIF, or WebP), such as screenshots or rendered diagrams, with an optional caption. Use this instead of a Markdown image link whenever the user should see an image: links to local files do not render for the user. If one image cannot be shown, the call fails and shows none.`,
		promptSnippet: "Show local images to the user",
		parameters: displayImageSchema,
		async execute(_toolCallId, { paths, caption }: DisplayImageToolInput, signal?: AbortSignal) {
			const captionLine = oneLine(caption ?? "", Number.POSITIVE_INFINITY);
			const lines: string[] = [];
			const images: ImageContent[] = [];
			for (const path of paths) {
				assertNotAborted(signal);
				let image: ResizedImage;
				try {
					image = await loadImage(path, cwd, shell, signal);
				} catch (error) {
					assertNotAborted(signal);
					throw new Error(`Cannot show ${path}: ${error instanceof Error ? error.message : String(error)}`);
				}
				lines.push(describeImage(path, image, captionLine));
				images.push({ type: "image", data: image.data, mimeType: image.mimeType });
			}
			return { content: [{ type: "text", text: lines.join("\n") }, ...images] };
		},
		present: presentDisplayImage,
	};
}
