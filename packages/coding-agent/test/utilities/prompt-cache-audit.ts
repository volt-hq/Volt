import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROMPT_CACHE_AUDIT_DIRECTORY } from "../../src/core/prompt-cache-audit.ts";

/** Every prompt-cache audit record written under the agent directory `directory`. */
export function readRecords(directory: string): Array<Record<string, unknown>> {
	const auditDirectory = join(directory, PROMPT_CACHE_AUDIT_DIRECTORY);
	return readdirSync(auditDirectory).flatMap((name) =>
		readFileSync(join(auditDirectory, name), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>),
	);
}
