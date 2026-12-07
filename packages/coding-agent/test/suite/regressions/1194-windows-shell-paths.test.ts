import { readFileSync, rmSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getShellPathMapping, mapShellPath } from "../../../src/utils/shell-paths.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// On Windows with Git Bash, `write` put `/tmp/x` in `C:\tmp\x` while bash read it from its `/tmp` mount (%TEMP%).
const mapping = process.platform === "win32" ? getShellPathMapping(undefined) : undefined;

describe.skipIf(mapping === undefined)(
	"regression #1194: file tools resolve POSIX paths as the bash shell does",
	() => {
		const harnesses: Harness[] = [];
		const files: string[] = [];

		afterEach(async () => {
			while (harnesses.length > 0) await harnesses.pop()?.cleanup();
			for (const file of files.splice(0)) rmSync(file, { force: true });
		});

		it("bash reads the file write created at /tmp", async () => {
			const harness = await createHarness();
			harnesses.push(harness);
			const posixPath = `/tmp/volt-1194-${process.pid}-${Date.now()}.txt`;
			const windowsPath = mapping && mapShellPath(mapping, posixPath);
			if (!windowsPath) throw new Error("expected /tmp to map to a Windows path");
			files.push(windowsPath);
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path: posixPath, content: "written by write" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("bash", { command: `cat ${posixPath}` })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("read", { path: posixPath })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("write then cat the file");

			const results = harness.session.messages.filter((message) => message.role === "toolResult");
			expect(results.map((result) => [result.toolName, result.isError])).toEqual([
				["write", false],
				["bash", false],
				["read", false],
			]);
			expect(getMessageText(results[1])).toContain("written by write");
			expect(getMessageText(results[2])).toBe("written by write");
			expect(readFileSync(windowsPath, "utf-8")).toBe("written by write");
		});
	},
);
