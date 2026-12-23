import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execCommand } from "../../../src/core/exec.ts";
import { bashExecutionToText } from "../../../src/core/messages.ts";
import { DefaultPackageManager } from "../../../src/core/package-manager.ts";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { sessionProjectionSource } from "../../../src/core/protocol/projection/entries.ts";
import { projectTranscriptItem } from "../../../src/core/protocol/projection/transcript.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createBashTool } from "../../../src/core/tools/bash.ts";
import { createInspectionToolDefinition } from "../../../src/core/tools/inspect.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

type CrashSignal = "SIGSEGV" | "SIGKILL" | "SIGABRT";

/** A Node program that prints a line, then ends itself with `signal`; the interval keeps it from exiting first. */
function crashScript(signal: CrashSignal): string {
	return `require("node:fs").writeSync(1, "partial\\n"); process.kill(process.pid, "${signal}"); setInterval(() => {}, 1000);`;
}

/** The program as the only command of a shell line: bash replaces itself with it, so the signal ends the shell's process. */
function crashCommand(signal: CrashSignal): string {
	return `"${process.execPath}" -e '${crashScript(signal)}'`;
}

function toolResponse(name: string, input: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

// Node gives no exit code for a process a signal ended. That was read as success, or as still running.
describe.skipIf(process.platform === "win32")("regression #1559: a command that a signal ended failed", () => {
	const harnesses: Harness[] = [];
	const directories: string[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	async function setup(options: HarnessOptions): Promise<Harness> {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	function toolResult(harness: Harness, toolName: string) {
		const result = harness.session.messages.find(
			(message) => message.role === "toolResult" && message.toolName === toolName,
		);
		if (result?.role !== "toolResult") throw new Error(`Expected a ${toolName} result`);
		return result;
	}

	it.each([
		{ signal: "SIGSEGV", code: 139 },
		{ signal: "SIGKILL", code: 137 },
		{ signal: "SIGABRT", code: 134 },
	] as const)("the bash tool returns an error with code $code after $signal", async ({ signal, code }) => {
		expect(code).toBe(128 + constants.signals[signal]);
		const result = await createBashTool(process.cwd()).execute("crash", { command: crashCommand(signal) });
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toMatch(new RegExp(`^partial\\n[^]*Command exited with code ${code}$`));
		expect(result.details).toEqual({ exitCode: code });
	});

	it.each([
		{ kind: "pipeline", command: "sh -c 'kill -SEGV $$' | cat" },
		{ kind: "list", command: "sh -c 'kill -SEGV $$'; true" },
	])("a $kind keeps the status the shell gives it", async ({ command }) => {
		const result = await createBashTool(process.cwd()).execute("shell-status", { command });
		expect(result.isError).not.toBe(true);
		expect(result.details).toMatchObject({ exitCode: 0 });
	});

	it("a background job ends as failed", async () => {
		const harness = await setup({ initialActiveToolNames: ["bash", "jobs"] });
		harness.setResponses([
			toolResponse("bash", { command: crashCommand("SIGSEGV"), background: true }),
			fauxAssistantMessage("It runs."),
			// The job's notice wakes the conversation.
			fauxAssistantMessage("Noted."),
		]);
		await harness.session.prompt("start the job");
		await harness.session.work.waitForIdle();
		await harness.session.waitForIdle();
		const [job, ...others] = harness.session.jobs.list();
		expect(others).toEqual([]);
		const { status, output } = harness.session.jobs.get(job!.id);
		expect(status).toBe("failed");
		expect(output).toContain("partial");
		expect(output).toContain("Command exited with code 139");
	});

	it("tools.bash resolves with the exit code in a run_code script", async () => {
		const harness = await setup({ settings: { codeMode: { enabled: true } } });
		const code = `const { exitCode, output } = await tools.bash({ command: ${JSON.stringify(crashCommand("SIGSEGV"))} });
return { exitCode, output };`;
		harness.setResponses([toolResponse("run_code", { code }), fauxAssistantMessage("done")]);
		await harness.session.prompt("run the script");
		const result = toolResult(harness, "run_code");
		expect(result.isError).toBe(false);
		expect(getMessageText(result)).toMatch(/"?exitCode"?: ?139/);
		expect(getMessageText(result)).toMatch(/"?output"?: ?"partial\\n"/);
	});

	it("a user's command is stored, told to the model, and shown on the phone as failed", async () => {
		const harness = await setup({});
		const { session, sessionManager, tempDir } = harness;
		await session.runUserBash(crashCommand("SIGSEGV"));

		const message = session.messages.at(-1);
		if (message?.role !== "bashExecution") throw new Error("Expected the command's entry");
		expect(message).toMatchObject({ output: "partial\n", exitCode: 139, cancelled: false });
		expect(bashExecutionToText(message)).toContain("Command exited with code 139");

		const { projection } = remoteProfile({
			grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1"] },
			redaction: { workspacePath: tempDir },
		});
		const entry = sessionManager.getCommittedEntry(sessionManager.getLeafId()!);
		const item = projectTranscriptItem(entry!, sessionProjectionSource(sessionManager), projection);
		expect(item).toMatchObject({ status: "failed" });
	});

	it("volt.exec answers 139 after a crash, and 143 for a command stopped at its timeout", async () => {
		const crashed = await execCommand(process.execPath, ["-e", crashScript("SIGSEGV")], process.cwd());
		expect(crashed).toEqual({ stdout: "partial\n", stderr: "", code: 139, killed: false });
		const stopped = await execCommand("sleep", ["5"], process.cwd(), { timeout: 200 });
		expect(stopped).toEqual({ stdout: "", stderr: "", code: 143, killed: true });
	});

	it("inspect reports an error", async () => {
		const directory = mkdtempSync(join(tmpdir(), "volt-1559-"));
		directories.push(directory);
		const gh = join(directory, "gh");
		writeFileSync(gh, "#!/bin/sh\necho partial\nkill -SEGV $$\n");
		chmodSync(gh, 0o755);
		vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH ?? ""}`);
		await expect(
			createInspectionToolDefinition(directory).execute(
				"inspect-crash",
				{ operation: "gh.issue.view", args: ["1"] },
				undefined,
				undefined,
				undefined as never,
			),
		).rejects.toThrow("partial\n\nInspection exited with code 139");
	});

	it("a failed package install still names the signal", async () => {
		const packages = new DefaultPackageManager({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			settingsManager: SettingsManager.inMemory(),
		}) as unknown as { runCommand(command: string, args: string[]): Promise<void> };
		await expect(packages.runCommand("sh", ["-c", "kill -SEGV $$"])).rejects.toThrow(/failed with signal SIGSEGV$/);
	});
});
