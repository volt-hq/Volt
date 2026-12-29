import { readFile } from "node:fs/promises";
import type { ImageContent } from "@hansjm10/volt-ai";
import {
	FINAL_IMAGE_CAPTION_MAX,
	FINAL_IMAGE_COUNT_MAX,
	FinalImageSchema,
	type FinalImagesSchema,
} from "@hansjm10/volt-protocol";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { type ResizedImage, resizeImage } from "../../utils/image-resize.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { resolveReadPathAsync, type ToolPathShell } from "./path-utils.ts";
import { oneLine } from "./present-utils.ts";
import { presentDisplayImage, presentFinalImages } from "./presenters.ts";

const MAX_IMAGES = FINAL_IMAGE_COUNT_MAX;
/** Most base64 one image takes. A phone fetches each image in one frame, which holds 4 MiB. */
const MAX_IMAGE_BASE64_BYTES = 3 * 1024 * 1024;

const imagePath = Type.String({
	description: "Path to a local image: relative to the working directory, absolute, or $VOLT_SCRATCH_DIR/file",
});
// Codex rejects the protocol regex's surrogate range. TypeBox refinements run locally and stay out of JSON Schema.
const presentCaption = Type.Optional(
	Type.Refine(
		Type.String({ description: "Short, single-line caption for this image", maxLength: FINAL_IMAGE_CAPTION_MAX }),
		(caption) => Check(FinalImageSchema.properties.caption, caption),
		() => `Expected a single-line caption of at most ${FINAL_IMAGE_CAPTION_MAX} characters.`,
	),
);
const presentSchema = Type.Object(
	{
		images: Type.Array(Type.Object({ path: imagePath, caption: presentCaption }, { additionalProperties: false }), {
			description: "Final images in display order",
			minItems: 1,
			maxItems: MAX_IMAGES,
		}),
	},
	{ additionalProperties: false },
);

const displayImageSchema = Type.Object({
	paths: Type.Array(imagePath, {
		description: `The images to show, in order (1 to ${MAX_IMAGES})`,
		minItems: 1,
		maxItems: MAX_IMAGES,
	}),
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
		throw new Error("the image could not be decoded or made small enough");
	}
	return image;
}

function describeImage(path: string, image: ResizedImage, caption: string): string {
	const original = `${image.originalWidth}x${image.originalHeight}`;
	const shown = `${image.width}x${image.height}`;
	return `${path} (${original}${shown === original ? "" : `, shown at ${shown}`})${caption && `: ${caption}`}`;
}

async function loadImages(
	cwd: string,
	shell: ToolPathShell,
	paths: string[],
	signal: AbortSignal | undefined,
	caption?: string,
): Promise<{ lines: string[]; images: ImageContent[] }> {
	const lines: string[] = [];
	const images: ImageContent[] = [];
	for (const path of paths) {
		assertNotAborted(signal);
		try {
			const image = await loadImage(path, cwd, shell, signal);
			if (caption !== undefined) lines.push(describeImage(path, image, caption));
			images.push({ type: "image", data: image.data, mimeType: image.mimeType });
		} catch (error) {
			assertNotAborted(signal);
			throw new Error(`Cannot show ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return { lines, images };
}

export function createPresentToolDefinition(
	cwd: string,
	options?: DisplayImageToolOptions,
): ToolDefinition<typeof presentSchema, { finalImages: Static<typeof FinalImagesSchema> }> {
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "present",
		label: "Present final images",
		description: `Attach 1 to ${MAX_IMAGES} local PNG, JPEG, GIF, or WebP images to your final answer. Call alone after all work and verification: success leaves only a final text reply, with no more tools. If any image fails, none are attached and you can retry.`,
		promptSnippet: "Deliver final images and finish with a text reply",
		promptGuidelines: [
			"For images the user should see with the final answer, call present alone after verification. Only selected images stay visible when the work folds. Skip it for text-only answers.",
		],
		parameters: presentSchema,
		present: presentFinalImages,
		async execute(_toolCallId, input, signal) {
			// Hooks can replace arguments after schema validation.
			if (!Check(presentSchema, input))
				throw new Error("Expected 1–5 images with optional single-line captions of at most 256 characters.");
			const { images } = await loadImages(
				cwd,
				shell,
				input.images.map(({ path }) => path),
				signal,
			);
			assertNotAborted(signal);
			const finalImages = input.images.map(({ caption }) => (caption?.trim() ? { caption: caption.trim() } : {}));
			return {
				content: [{ type: "text", text: `Attached ${images.length} image(s) to the final reply.` }, ...images],
				details: { finalImages },
				disposition: "final_response",
			};
		},
	};
}

export function createDisplayImageToolDefinition(
	cwd: string,
	options?: DisplayImageToolOptions,
): ToolDefinition<typeof displayImageSchema, undefined> {
	const shell: ToolPathShell = { shellPath: options?.shellPath };
	return {
		name: "display_image",
		label: "display_image",
		description: `Show the user 1 to ${MAX_IMAGES} local images (PNG, JPEG, GIF, or WebP), such as screenshots or rendered diagrams, with an optional caption. For progress previews use this instead of a Markdown image link. Local links do not render, and previews fold with the work. If one image cannot be shown, the call fails and shows none.`,
		promptSnippet: "Show local images to the user",
		parameters: displayImageSchema,
		async execute(_toolCallId, { paths, caption }: DisplayImageToolInput, signal?: AbortSignal) {
			const captionLine = oneLine(caption ?? "", Number.POSITIVE_INFINITY);
			const { lines, images } = await loadImages(cwd, shell, paths, signal, captionLine);
			return { content: [{ type: "text", text: lines.join("\n") }, ...images] };
		},
		present: presentDisplayImage,
	};
}
