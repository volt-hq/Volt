import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getScratchDirectoryName,
	getScratchSessionsDirectory,
	getSystemTempDirectory,
	VOLT_SYSTEM_TEMP_DIR_ENV,
} from "../../../src/core/session-scratch.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import { type BashToolDetails, createBashTool } from "../../../src/core/tools/bash.ts";
import { getShellPathMapping, mapShellPath } from "../../../src/utils/shell-paths.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";
import { createHostHarness } from "../host-harness.ts";

// Agents wrote temporary files wherever they guessed the platform's temp directory was, and nothing removed them.
describe("regression #1199: each session has a scratch directory for its temporary files", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function sessionScratch(): Promise<{ harness: Harness; directory: string }> {
		const harness = await createHarness();
		harnesses.push(harness);
		const directory = join(
			getScratchSessionsDirectory(harness.scratchRoot),
			getScratchDirectoryName(harness.session.sessionId),
		);
		return { harness, directory };
	}

	function toolResults(harness: Harness) {
		return harness.session.messages.filter((message) => message.role === "toolResult");
	}

	it("resolves the same scratch alias in each session without exposing its directory in the prompt", async () => {
		const first = await sessionScratch();
		const second = await sessionScratch();
		const path = "$VOLT_SCRATCH_DIR/notes/draft file.txt";
		vi.stubEnv("VOLT_SCRATCH_DIR", first.harness.tempDir);
		for (const [index, { harness, directory }] of [first, second].entries()) {
			expect(harness.session.systemPrompt).toContain("$VOLT_SCRATCH_DIR/");
			expect(harness.session.systemPrompt).not.toContain(getScratchDirectoryName(harness.session.sessionId));
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("write", { path, content: String(index) }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("save and read a draft");
			expect(getMessageText(toolResults(harness)[1])).toBe(String(index));
			expect(readFileSync(join(directory, "scratch", "notes", "draft file.txt"), "utf8")).toBe(String(index));
			expect(existsSync(join(harness.tempDir, "$VOLT_SCRATCH_DIR"))).toBe(false);
		}
		expect(readFileSync(join(first.directory, "scratch", "notes", "draft file.txt"), "utf8")).toBe("0");
	});

	it("leaves other variables and similar directory names literal", async () => {
		const { harness } = await sessionScratch();
		for (const path of ["$VOLT_SCRATCH_DIR-other", "$HOME"]) {
			writeFileSync(join(harness.tempDir, path), "literal");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("read the literal file");
			expect(getMessageText(toolResults(harness).at(-1))).toBe("literal");
		}
	});

	it("points bash commands and the programs they run at the scratch directory", async () => {
		const { harness, directory } = await sessionScratch();
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", {
						command: `node -e "console.log(require('os').tmpdir() === process.env.VOLT_SCRATCH_DIR)"; mktemp`,
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("make a temp file");

		const [result] = toolResults(harness);
		expect(result.isError).toBe(false);
		const [nodeSeesScratch, tempFile] = getMessageText(result).trim().split(/\r?\n/);
		// On macOS and Linux a scratch path over 64 bytes (a long tmpdir(), such as macOS's) keeps the system TMPDIR.
		const scratchIsTemp =
			process.platform === "win32" || Buffer.byteLength(join(directory, "scratch"), "utf8") <= 104 - 40;
		expect(nodeSeesScratch).toBe(String(scratchIsTemp));
		const tempFileName = tempFile.split("/").pop() ?? "";
		expect(existsSync(join(directory, "scratch", tempFileName))).toBe(scratchIsTemp);
		if (!scratchIsTemp) rmSync(tempFile, { force: true });
	});

	it("writes the full output of a truncated bash result to the output directory", async () => {
		const { harness, directory } = await sessionScratch();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "seq 1 5000" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("print a lot");

		const details = toolResults(harness)[0]?.details as BashToolDetails | undefined;
		expect(details?.fullOutputPath?.startsWith(join(directory, "output"))).toBe(true);
	});

	it("removes an in-memory session's scratch directory when it closes", async () => {
		const { harness, directory } = await sessionScratch();
		expect(existsSync(join(directory, "scratch"))).toBe(true);

		harness.session.dispose();
		await harness.session.waitForClosed();

		expect(existsSync(directory)).toBe(false);
	});

	it("gives custom operations the command unchanged, and on Windows the user's TEMP for the shell's /tmp mount", async () => {
		let spawned: { command: string; env: NodeJS.ProcessEnv | undefined } | undefined;
		const scratchDirectory = join("scratch-root", "scratch");
		const bash = createBashTool(process.cwd(), {
			scratch: { scratchDirectory, outputDirectory: join("scratch-root", "output") },
			operations: {
				exec: async (command, _cwd, { env }) => {
					spawned = { command, env };
					return { exitCode: 0 };
				},
			},
		});

		await bash.execute("call", { command: "true" });

		expect(spawned?.env?.VOLT_SCRATCH_DIR).toBe(scratchDirectory);
		expect(spawned?.env?.TMPDIR).toBe(scratchDirectory);
		if (process.platform === "win32") {
			expect(spawned?.env?.TEMP).toBe(process.env.TEMP);
			expect(spawned?.env?.TMP).toBe(process.env.TMP);
		} else {
			expect(spawned?.env?.TEMP).toBe(scratchDirectory);
			expect(spawned?.env?.TMP).toBe(scratchDirectory);
		}
		expect(spawned?.command).toBe("true");
	});

	it.skipIf(process.platform === "win32")(
		"keeps the system temp directory when a Unix socket path under the scratch directory would be too long",
		async () => {
			const envs: Array<NodeJS.ProcessEnv | undefined> = [];
			const run = async (scratchDirectory: string) => {
				const bash = createBashTool(process.cwd(), {
					scratch: { scratchDirectory, outputDirectory: join(scratchDirectory, "..", "output") },
					operations: {
						exec: async (_command, _cwd, options) => {
							envs.push(options.env);
							return { exitCode: 0 };
						},
					},
				});
				await bash.execute("call", { command: "true" });
				return envs.at(-1);
			};
			vi.stubEnv("TMPDIR", "/system-temp");
			vi.stubEnv("TMP", "/system-temp");
			vi.stubEnv("TEMP", "/system-temp");

			const longScratch = `/${"d".repeat(60)}/scratch`;
			const long = await run(longScratch);
			expect(long?.VOLT_SCRATCH_DIR).toBe(longScratch);
			expect([long?.TMPDIR, long?.TMP, long?.TEMP]).toEqual(["/system-temp", "/system-temp", "/system-temp"]);

			const shortScratch = "/tmp/volt-1000/0123456789abcdef/scratch";
			const short = await run(shortScratch);
			expect([short?.TMPDIR, short?.TMP, short?.TEMP]).toEqual([shortScratch, shortScratch, shortScratch]);
		},
	);

	it("tells a Volt process a command runs where the shared scratch root is", async () => {
		let env: NodeJS.ProcessEnv | undefined;
		const scratchDirectory = mkdtempSync(join(tmpdir(), "volt-1199-scratch-"));
		const bash = createBashTool(process.cwd(), {
			scratch: { scratchDirectory, outputDirectory: join(scratchDirectory, "output") },
			operations: {
				exec: async (_command, _cwd, options) => {
					env = options.env;
					return { exitCode: 0 };
				},
			},
		});
		const sessionsDirectory = getScratchSessionsDirectory();
		try {
			await bash.execute("call", { command: "volt -p hi" });

			expect(env?.[VOLT_SYSTEM_TEMP_DIR_ENV]).toBe(getSystemTempDirectory());
			// What the process sees once the shell has exported the scratch directory as TMP and TEMP too.
			vi.stubEnv(VOLT_SYSTEM_TEMP_DIR_ENV, env?.[VOLT_SYSTEM_TEMP_DIR_ENV]);
			for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, scratchDirectory);
			expect(getScratchSessionsDirectory()).toBe(sessionsDirectory);
		} finally {
			rmSync(scratchDirectory, { recursive: true, force: true });
		}
	});

	// Holds when this shell is the first MSYS process; with another one running, the mount is that one's anyway.
	const mapping = process.platform === "win32" ? getShellPathMapping(undefined) : undefined;
	it.skipIf(mapping === undefined)("keeps the shell's /tmp mount where the file tools resolve it", async () => {
		const { harness } = await sessionScratch();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "cygpath -w /tmp" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("where is /tmp");

		const expected = mapping && mapShellPath(mapping, "/tmp");
		expect(getMessageText(toolResults(harness)[0]).trim().toLowerCase()).toBe(expected?.toLowerCase());
	});

	it("nests a subagent's scratch directory under its parent's", async () => {
		const root = mkdtempSync(join(tmpdir(), "volt-1199-"));
		const baseDir = join(root, ".volt", "agents");
		const harness = await createHostHarness({
			globalSettings: { scratch: { root } },
			subagents: [
				{
					name: "scout",
					description: "scout description",
					tools: ["read"],
					systemPrompt: "scout system prompt",
					source: "project",
					sourceInfo: createSyntheticSourceInfo(join(baseDir, "scout.md"), {
						source: "local",
						scope: "project",
						baseDir,
					}),
					filePath: join(baseDir, "scout.md"),
				},
			],
		});
		try {
			const parent = await harness.openStartup();
			harness.faux.setResponses([runsUntilStopped]);
			const manager = parent.session.getSubagentToolManager();
			const started = await manager?.startWork?.("scout", "inspect auth");
			if (!started) throw new Error("Expected the subagent to start");
			await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1));
			const child = manager?.childConversation?.(started.conversation);
			if (!child) throw new Error("Expected the running child");

			const parentDirectory = join(
				getScratchSessionsDirectory(root),
				getScratchDirectoryName(parent.session.sessionId, parent.session.sessionRef?.storeId),
			);
			const childName = getScratchDirectoryName(child.session.sessionId, child.session.sessionRef?.storeId);
			const childScratch = join(parentDirectory, childName, "scratch");
			expect(existsSync(childScratch)).toBe(true);
			expect(child.session.systemPrompt).toContain("$VOLT_SCRATCH_DIR/");
			expect(child.session.systemPrompt).not.toContain(childName);

			await parent.work.cancel(started.workId);
			await vi.waitFor(() => expect(manager?.childConversation?.(started.conversation)).toBeUndefined());
		} finally {
			await harness.cleanup();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/** A child response that runs until the child's run is aborted. */
const runsUntilStopped: FauxResponseStep = async (_context, options) => {
	const signal = options?.signal;
	await new Promise<void>((resolve) => {
		if (signal?.aborted) resolve();
		signal?.addEventListener("abort", () => resolve(), { once: true });
	});
	return fauxAssistantMessage("", { stopReason: "aborted" });
};
