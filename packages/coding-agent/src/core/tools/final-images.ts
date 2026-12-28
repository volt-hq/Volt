import { FinalImagesSchema } from "@hansjm10/volt-protocol";
import type { Static } from "typebox";
import { Check } from "typebox/value";

/** The durable selection, not a transient disposition or a tool name alone, identifies a final gallery. */
export function selectedFinalImages(
	message: { toolName: string; isError: boolean; details?: unknown },
	imageCount: number,
): Static<typeof FinalImagesSchema> | undefined {
	if (message.toolName !== "present" || message.isError || !imageCount) return undefined;
	const { details } = message;
	if (!details || typeof details !== "object" || !("finalImages" in details)) return undefined;
	// Hooks can make a failed selection look successful without triggering a final reply.
	if ("finalResponse" in details && details.finalResponse === false) return undefined;
	const images = details.finalImages;
	return Check(FinalImagesSchema, images) && images.length === imageCount ? images : undefined;
}
