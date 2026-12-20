import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as sdk from "../src/index.ts";
import { createCliDirs, runCli } from "./cli-process.ts";

it("offers the full SDK to bundled extensions and loads InteractiveMode only on access", async () => {
	const dirs = createCliDirs();
	const extension = join(dirs.projectDir, "probe.ts");
	const result = join(dirs.projectDir, "result.json");
	writeFileSync(
		extension,
		`import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineManifest } from "@hansjm10/volt-coding-agent";
import * as sdk from "@hansjm10/volt-coding-agent";

export const manifest = defineManifest({ id: "probe", displayName: "Probe" });
export default function () {
	const fromCli = createRequire(process.argv[1]);
	const entry = fromCli.resolve("./interactive-mode.js");
	const common = require("@hansjm10/volt-coding-agent");
	const names = Object.keys(common).sort();
	const unloaded = !fromCli.cache[entry];
	const mode = sdk.InteractiveMode;
	const loaded = !!fromCli.cache[entry];
	writeFileSync("result.json", JSON.stringify({
		names, unloaded, loaded,
		sameHelper: common.defineManifest === defineManifest,
		sameClass: typeof mode === "function" && mode === common.InteractiveMode && mode === fromCli(entry).InteractiveMode,
	}));
}`,
	);
	const { code, stderr } = await runCli(["-e", extension, "--list-models"], { dirs });
	expect(code, stderr).toBe(0);
	expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({
		names: Object.keys(sdk).sort(),
		unloaded: true,
		loaded: true,
		sameHelper: true,
		sameClass: true,
	});
});
