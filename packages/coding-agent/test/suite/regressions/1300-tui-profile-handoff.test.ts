import fs from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as tui from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { selectConfig } from "../../../src/cli/config-selector.ts";
import { selectSession } from "../../../src/cli/session-picker.ts";
import { showStartupSelector } from "../../../src/cli/startup-ui.ts";
import { initTheme, stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { createHarness } from "../harness.ts";
import { createTuiHarness } from "../tui-harness.ts";

const terminals = vi.hoisted(() => [] as VirtualTerminal[]);
vi.mock("@hansjm10/volt-tui", async (original) => {
	function ProcessTerminal() {
		const terminal = new VirtualTerminal();
		terminals.push(terminal);
		return terminal;
	}
	return { ...(await original<typeof tui>()), ProcessTerminal };
});

afterEach(() => {
	terminals.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("#1300 profile handoff", () => {
	for (const override of ["tilde", "file URL"]) {
		it.each(["startup", "picker", "config"] as const)(
			`profiles %s in the resolved agent directory (${override})`,
			async (screen) => {
				const harness = await createHarness();
				const { settingsManager, tempDir } = harness;
				const project = join(tempDir, "project");
				const agentDir = join(tempDir, "volt-data");
				const cwd = process.cwd();
				try {
					await fs.mkdir(project);
					process.chdir(project);
					vi.stubEnv("HOME", tempDir);
					vi.stubEnv("USERPROFILE", tempDir);
					vi.stubEnv("VOLT_CODING_AGENT_DIR", override === "tilde" ? "~/volt-data" : pathToFileURL(agentDir).href);
					vi.stubEnv("VOLT_TUI_PROFILE", "1");
					initTheme("dark");
					let result: Promise<unknown>;
					if (screen === "startup") {
						result = showStartupSelector(settingsManager, "Pick", [{ label: "First", value: 1 }]);
					} else if (screen === "picker") {
						result = selectSession(
							async () => [],
							async () => [],
							undefined,
						);
					} else {
						result = selectConfig({
							settingsManager,
							cwd: project,
							agentDir,
							resolvedPaths: { extensions: [], prompts: [], themes: [], skills: [] },
						});
					}
					await vi.waitFor(() => expect(terminals).toHaveLength(1));
					terminals[0]!.sendInput(screen === "config" ? "\x03" : "\x1b");
					await result;
					expect(await fs.readdir(project)).toEqual([]);
					const profile = await fs.readFile(join(agentDir, `tui-profile-${process.pid}.jsonl`), "utf8");
					expect(JSON.parse(profile.split("\n")[0]!).mode).toBe("regular");
				} finally {
					process.chdir(cwd);
					stopThemeWatcher();
					await harness.cleanup();
				}
			},
		);
	}

	it("does not toggle a config resource after Ctrl+C in the same turn", async () => {
		const harness = await createHarness();
		const { settingsManager, tempDir } = harness;
		const toggle = vi.spyOn(settingsManager, "setSkillPaths");
		try {
			const result = selectConfig({
				settingsManager,
				cwd: tempDir,
				agentDir: tempDir,
				resolvedPaths: {
					extensions: [],
					prompts: [],
					themes: [],
					skills: [
						{
							path: join(tempDir, "test", "SKILL.md"),
							enabled: true,
							metadata: { origin: "top-level", scope: "user", source: "auto" },
						},
					],
				},
			});
			await vi.waitFor(() => expect(terminals).toHaveLength(1));
			const terminal = terminals[0]!;
			terminal.sendInput(" ");
			terminal.sendInput("\x03");
			terminal.sendInput(" ");
			await result;
			expect(toggle).toHaveBeenCalledOnce();
		} finally {
			stopThemeWatcher();
			await harness.cleanup();
		}
	});

	it("finishes the picker only once and waits for the profile before returning", async () => {
		const harness = await createHarness();
		vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.tempDir);
		initTheme("dark");
		const reply = Promise.withResolvers<void>();
		const write = Promise.withResolvers<void>();
		const prepare = vi.spyOn(tui, "prepareTuiHandoff");
		const flush = vi.spyOn(tui, "flushTuiProfiles").mockReturnValue(write.promise);
		try {
			const result = selectSession(
				async () => [],
				async () => [],
				undefined,
			);
			const terminal = terminals[0]!;
			const stop = vi.spyOn(terminal, "stop");
			const drain = terminal.drainInput.bind(terminal);
			vi.spyOn(terminal, "drainInput").mockImplementation(async (...args) => {
				await drain(...args);
				await reply.promise;
			});
			let returned = false;
			void result.then(() => {
				returned = true;
			});
			terminal.sendInput("\x1b");
			terminal.sendInput("\x1b");
			expect(prepare).toHaveBeenCalledExactlyOnceWith(terminal);
			expect(stop).not.toHaveBeenCalled();
			reply.resolve();
			await vi.waitFor(() => expect(flush).toHaveBeenCalledOnce());
			expect(stop).toHaveBeenCalledOnce();
			expect(returned).toBe(false);
			write.resolve();
			await expect(result).resolves.toBeNull();
		} finally {
			reply.resolve();
			write.resolve();
			stopThemeWatcher();
			await harness.cleanup();
		}
	});

	it.each(["status", "resume"])("still stops and disposes after drain and %s clear both fail", async (report) => {
		const harness = await createTuiHarness();
		try {
			const { terminal, ui, submit } = await harness.startMode();
			if (report === "status") ui.setProgramStatus({ state: "idle", app: "volt" });
			else ui.setProgramResume({ token: "test", cwd: harness.tempDir, argv: ["volt"] });
			const error = new Error("terminal output failed");
			const drain = vi.spyOn(terminal, "drainInput").mockRejectedValueOnce(error);
			const write = terminal.write.bind(terminal);
			const clear = vi.fn();
			vi.spyOn(terminal, "write").mockImplementation((data) => {
				if (data.includes(report === "status" ? "7501;state=clear" : ":clear=1:")) {
					clear();
					throw error;
				}
				write(data);
			});
			const stop = vi.spyOn(terminal, "stop");
			const dispose = vi.spyOn(harness.connector, "dispose");
			const exit = vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("exit intercepted");
			});
			await submit("/quit");
			expect(drain).toHaveBeenCalledOnce();
			expect(clear).toHaveBeenCalledOnce();
			expect(stop).toHaveBeenCalledOnce();
			expect(dispose).toHaveBeenCalledOnce();
			expect(exit).toHaveBeenCalledOnce();
		} finally {
			await harness.cleanup();
		}
	});

	it("restores stdin before waiting for disk and flushes before process.exit on /quit", async () => {
		const harness = await createTuiHarness();
		vi.stubEnv("VOLT_TUI_PROFILE", "1");
		const release = Promise.withResolvers<void>();
		try {
			const mode = await harness.startMode();
			const stop = vi.spyOn(mode.terminal, "stop");
			const exit = vi.spyOn(process, "exit").mockImplementation(() => {
				throw new Error("exit intercepted");
			});
			const file = join(harness.tempDir, `tui-profile-${process.pid}.jsonl`);
			const append = fs.appendFile;
			const entered = vi.fn();
			vi.spyOn(fs, "appendFile").mockImplementation(async (...args) => {
				if (args[0] === file) {
					entered();
					await release.promise;
				}
				await append(...args);
			});
			const quit = mode.submit("/quit");
			await vi.waitFor(() => {
				expect(stop).toHaveBeenCalledOnce();
				expect(entered).toHaveBeenCalled();
			});
			expect(exit).not.toHaveBeenCalled();
			release.resolve();
			await quit;
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
			expect(await fs.readFile(file, "utf8")).toContain('"mode":"regular"');
		} finally {
			release.resolve();
			await tui.flushTuiProfiles();
			await harness.cleanup();
		}
	});
});
