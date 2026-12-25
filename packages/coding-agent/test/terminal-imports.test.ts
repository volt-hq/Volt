import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps the conversation host and daemon out of the interactive terminal's startup chunks", async () => {
	const { metafile } = await build({
		absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
		entryPoints: ["src/cli.ts"],
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		packages: "external",
		metafile: true,
		write: false,
		outdir: "out",
	});

	// Follow only the lazy entry points selected by an interactive launch and every static dependency.
	const entries = new Set([
		"src/cli.ts",
		"src/cli-main.ts",
		"src/main-interactive.ts",
		"src/modes/interactive/terminal-host.ts",
	]);
	const chunks = new Set<string>();
	for (const [path, output] of Object.entries(metafile.outputs)) {
		if (output.entryPoint && entries.has(output.entryPoint)) chunks.add(path);
	}
	expect(chunks.size).toBe(entries.size);
	const inputs = new Set<string>();
	for (const path of chunks) {
		const output = metafile.outputs[path];
		for (const dependency of output.imports) {
			if (!dependency.external && dependency.kind !== "dynamic-import") chunks.add(dependency.path);
		}
		for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
			if (bytesInOutput > 0) inputs.add(input);
		}
	}
	expect(inputs).toContain("src/modes/interactive/interactive-mode.ts");
	expect(inputs).toContain("src/modes/interactive/daemon-connector.ts");
	for (const hostModule of [
		"src/main-runtime.ts",
		"src/utils/image-codec.ts",
		"src/cli/agent-options.ts",
		"src/modes/interactive/components/remote-control-center.ts",
		"src/daemon/main.ts",
		"src/daemon/worker/process.ts",
		"src/core/protocol/server/connection.ts",
		"src/core/host/conversation-host.ts",
		"src/core/extensions/loader.ts",
		"src/core/review.ts",
	]) {
		expect(inputs.has(hostModule), hostModule).toBe(false);
	}
});
