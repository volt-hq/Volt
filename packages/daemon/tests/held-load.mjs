import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const manifest = { id: "held-load", displayName: "Held load" };

// The two daemon generations and the client live in different processes.
export default async function heldLoad() {
	const root = process.env.VOLT_CODING_AGENT_DIR;
	const held = join(root, "hold");
	if (existsSync(held)) {
		writeFileSync(join(root, "waiting"), "");
		while (existsSync(held)) await delay(50);
	}
}
