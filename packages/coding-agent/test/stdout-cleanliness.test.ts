import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCliDirs, runCli } from "./cli-process.ts";

function runWithFakeNpm(args: string[]) {
	const dirs = createCliDirs();
	const projectConfigDir = join(dirs.projectDir, ".volt");
	mkdirSync(projectConfigDir);

	const fakeNpmPath = join(dirs.root, "fake-npm.mjs");
	writeFileSync(
		fakeNpmPath,
		[
			'console.log("changed 1 package in 471ms");',
			'console.log("found 0 vulnerabilities");',
			"process.exit(0);",
		].join("\n"),
		"utf-8",
	);

	writeFileSync(
		join(projectConfigDir, "settings.json"),
		JSON.stringify(
			{
				packages: ["npm:fake-package"],
				npmCommand: [process.execPath, fakeNpmPath],
			},
			null,
			2,
		),
		"utf-8",
	);

	return runCli(args, { dirs, offline: false, timeoutMs: 30_000, captureStdout: true });
}

describe("stdout cleanliness in non-interactive modes", () => {
	it("prints --version to stdout when stdout is redirected", async () => {
		const result = await runWithFakeNpm(["--version"]);

		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
		expect(result.stderr).toBe("");
	});

	it("prints --version with other flags through the full startup", async () => {
		const result = await runWithFakeNpm(["--offline", "--version"]);

		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("prints plain --help to stdout when stdout is redirected", async () => {
		const result = await runWithFakeNpm(["--help"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Usage:");
		expect(result.stderr).not.toContain("Usage:");
	});

	it("keeps stdout empty for --mode json --help while routing trusted startup chatter to stderr", async () => {
		const result = await runWithFakeNpm(["--mode", "json", "--help", "--approve"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("changed 1 package in 471ms");
		expect(result.stderr).toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("Usage:");
	});

	it("keeps stdout empty for -p --help while routing trusted startup chatter to stderr", async () => {
		const result = await runWithFakeNpm(["-p", "--help", "--approve"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("changed 1 package in 471ms");
		expect(result.stderr).toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("Usage:");
	});

	it("ignores untrusted project package installs for help", async () => {
		const result = await runWithFakeNpm(["-p", "--help"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).not.toContain("changed 1 package in 471ms");
		expect(result.stderr).not.toContain("found 0 vulnerabilities");
		expect(result.stderr).toContain("Usage:");
	});
});
