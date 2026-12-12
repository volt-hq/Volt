import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { DefaultPackageManager } from "../../../src/core/package-manager.ts";
import { inspectStorePackage } from "../../../src/store/inspector.ts";
import { createHarness } from "../harness.ts";

it("previews a prompt matched by both a manifest directory and a glob only once", async () => {
	const harness = await createHarness();
	try {
		const root = join(harness.tempDir, "package");
		mkdirSync(join(root, "prompts"), { recursive: true });
		writeFileSync(join(root, "prompts", "review.md"), "Review this change.");
		writeFileSync(join(root, "package.json"), JSON.stringify({ volt: { prompts: ["prompts", "prompts/*.md"] } }));

		const manager = new DefaultPackageManager({
			cwd: harness.tempDir,
			agentDir: join(harness.tempDir, "agent"),
			settingsManager: harness.settingsManager,
		});
		const resolved = await manager.resolveExtensionSources([root]);
		const prompts = resolved.prompts.map(({ path }) => relative(root, path).replace(/\\/g, "/"));
		const preview = await inspectStorePackage({ source: root, cwd: harness.tempDir });
		expect(prompts).toEqual(["prompts/review.md"]);
		expect(preview.discoveredResources.prompts).toEqual(prompts);
	} finally {
		await harness.cleanup();
	}
});
