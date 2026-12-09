import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

function runCli(args: string[], env: NodeJS.ProcessEnv) {
	return spawnSync(
		process.execPath,
		[
			"--experimental-strip-types",
			"--conditions=volt-source",
			"--disable-warning=ExperimentalWarning",
			cliPath,
			...args,
		],
		{ encoding: "utf8", env, timeout: 30_000 },
	);
}

describe("volt daemon print-env from the CLI entry", () => {
	it("prints the environment between two markers, without the marker", () => {
		const marker = `__VOLT_ENV_${randomUUID()}__`;
		const result = runCli(["daemon", "print-env"], {
			...process.env,
			VOLT_ENV_MARKER: marker,
			FROM_PROFILE: 'quote " newline \n ok',
		});

		expect(result.status).toBe(0);
		expect(result.stdout.startsWith(marker)).toBe(true);
		expect(result.stdout.endsWith(marker)).toBe(true);
		const payload = result.stdout.slice(marker.length, -marker.length);
		expect(payload).not.toContain(marker);
		const printed = JSON.parse(payload) as Record<string, string>;
		expect(printed.FROM_PROFILE).toBe('quote " newline \n ok');
		expect(printed).not.toHaveProperty("VOLT_ENV_MARKER");
	});

	it("prints nothing and fails outside environment resolution", () => {
		const { VOLT_ENV_MARKER: _marker, ...env } = process.env;
		const result = runCli(["daemon", "print-env"], env);

		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("internal to voltd's environment resolution");
	});
});
