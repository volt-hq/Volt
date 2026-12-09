import { digestClientInputPayload, normalizeClientInputPayload } from "../../src/core/session-entry-codec.ts";
import type { ClientInputCommand, ClientInputPayloadInput } from "../../src/core/session-manager.ts";

/** The semantic digest the session writer records for a client input, from its unnormalized payload. */
export function createClientInputSemanticDigest(command: ClientInputCommand, input: ClientInputPayloadInput): string {
	return digestClientInputPayload(command, normalizeClientInputPayload(command, input));
}
