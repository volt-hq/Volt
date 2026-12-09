import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getShellPathMapping } from "../../../src/utils/shell-paths.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// Git Bash rewrote `/tmp/x` meant for another machine into `C:/Users/.../Temp/x` when it started a Windows program.
// The bash tool tells the model how to keep such a path as written, only when its shell is MSYS.
const msys = process.platform === "win32" && getShellPathMapping(undefined)?.kind === "msys";

describe("regression #1209: MSYS path conversion of arguments meant for another machine", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	it("gives the session's bash tool the MSYS2_ARG_CONV_EXCL guideline only for an MSYS shell", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		// The harness's custom system prompt leaves tool guidelines out, so read them from the registered tool.
		const bash = harness.session.getAllTools().find((tool) => tool.name === "bash");
		const guidelines = (bash?.promptGuidelines ?? []).join("\n");
		expect(bash).toBeDefined();
		if (msys) expect(guidelines).toContain("MSYS2_ARG_CONV_EXCL='*'");
		else expect(guidelines).not.toContain("MSYS2_ARG_CONV_EXCL");
	});

	it.skipIf(!msys)("MSYS2_ARG_CONV_EXCL='*' passes POSIX paths to a Windows program as written", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const printArgs = `node -e "console.log(JSON.stringify(process.argv.slice(1)))" /tmp/x /`;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: printArgs })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: `MSYS2_ARG_CONV_EXCL='*' ${printArgs}` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("print the arguments with and without conversion");

		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => result.isError)).toEqual([false, false]);
		const [converted, kept] = results.map((result) => JSON.parse(getMessageText(result).trim()) as string[]);
		expect(converted).not.toEqual(["/tmp/x", "/"]);
		expect(kept).toEqual(["/tmp/x", "/"]);
	});
});
