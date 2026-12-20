// Regression for https://github.com/volt-hq/Volt/issues/1432
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const repo = join(__dirname, "../../../../..");
const broken = "```ts check\nexport const greeting: string = 1;\n```\n";
const clean = broken.replace("string", "number");

// Exercise the checkout's pinned compiler and a known mapper, not a global server or a project's executable.
describe("TypeScript content mapper diagnostics", () => {
	let harness: Harness;
	afterEach(async () => {
		await harness?.cleanup();
	});

	async function project(runExternalCode: boolean) {
		harness = await createHarness({
			settings: {
				lsp: {
					enabled: true,
					inlineDiagnosticsMs: 15000,
					servers: {
						typescript: {
							command: [process.execPath, join(repo, "node_modules/typescript/bin/tsc"), "--lsp", "--stdio"],
							fileExtensions: [".ts", ".js", ".md", ".astro"],
							initializationOptions: { runExternalCode },
						},
					},
				},
			},
		});
		const root = harness.tempDir;
		cpSync(join(repo, "scripts/docs-content-mapper"), join(root, "mapper"), { recursive: true });
		writeFileSync(
			join(root, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: { strict: true, allowJs: true, checkJs: true, noEmit: true },
				include: ["*.ts", "*.js", "*.md", "*.astro"],
				contentMappers: [{ package: "./mapper" }],
			}),
		);
		writeFileSync(join(root, "example.md"), broken);
		writeFileSync(join(root, "page.astro"), broken);
		writeFileSync(join(root, "plain.js"), "export const j = 2;\n");
		writeFileSync(join(root, "plain.ts"), "export const n = 1;\n");
	}

	async function check(...requests: Array<{ path: string; content?: string }>) {
		harness.setResponses([
			...requests.map(({ path, content }) =>
				fauxAssistantMessage(
					content === undefined
						? fauxToolCall("lsp", { action: "diagnostics", path })
						: fauxToolCall("write", { path, content }),
					{ stopReason: "toolUse" },
				),
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Check the fixture files");
		return harness.session.messages.flatMap((message) => (message.role === "toolResult" ? [message] : []));
	}

	it("does not call an unchecked file clean or turn a successful write into a failure", async () => {
		await project(false);
		const [explicit, write, repeated, ts, js] = await check(
			{ path: "example.md" },
			{ path: "example.md", content: clean },
			{ path: "example.md", content: broken },
			{ path: "plain.ts" },
			{ path: "plain.js" },
		);
		for (const result of [explicit, write]) {
			expect(result.details).toMatchObject({
				lsp: {
					outcome: "unavailable",
					reason: "content-mapper-disabled",
					freshness: "unknown",
					diagnosticCount: 0,
				},
			});
			expect(getMessageText(result)).toContain("runExternalCode");
			expect(getMessageText(result)).not.toContain("No diagnostics");
		}
		expect(explicit.isError).toBe(true);
		expect(write.isError).toBe(false);
		expect(write.details).toMatchObject({ lsp: { baseline: { source: "unavailable" } } });
		expect(repeated.details).toMatchObject({ lsp: { outcome: "unavailable", freshness: "unknown" } });
		expect(getMessageText(repeated)).not.toContain("runExternalCode");
		expect(readFileSync(join(harness.tempDir, "example.md"), "utf8")).toBe(broken);
		for (const native of [ts, js])
			expect(native.details).toMatchObject({ lsp: { outcome: "empty", freshness: "fresh" } });
	});

	it("distinguishes an active mapper from a routed extension without one", async () => {
		await project(true);
		const [error, repaired, unmapped, ambiguous] = await check(
			{ path: "example.md" },
			{ path: "example.md", content: clean },
			{ path: "page.astro" },
			{ path: "example.md", content: "```ts check\n1;\n```\n" },
		);
		expect(getMessageText(error)).toContain("2322");
		expect(repaired.details).toMatchObject({ lsp: { outcome: "empty", freshness: "fresh" } });
		for (const result of [unmapped, ambiguous]) {
			expect(result.details).toMatchObject({
				lsp: { outcome: "unavailable", reason: "content-mapper-unverified", freshness: "unknown" },
			});
			expect(getMessageText(result)).toContain("content mapper");
		}
	});
});
