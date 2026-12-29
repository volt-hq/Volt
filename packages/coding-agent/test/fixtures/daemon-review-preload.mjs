// The adapters load source as native ESM; run-coding-agent-source.mjs loads a
// separate provider registry through Jiti. Seed that registry before the CLI.
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import "./daemon-review-provider.ts";

if (process.argv[2] === "daemon" && process.argv[3] === "worker") {
	const jiti = createJiti(import.meta.url, {
		tsconfigPaths: fileURLToPath(new URL("../../../../tsconfig.json", import.meta.url)),
	});
	await jiti.import(fileURLToPath(new URL("./daemon-review-provider.ts", import.meta.url)));
}
