// Regression: https://github.com/volt-hq/Volt/issues/2098
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ProgramResume, TUI, TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { parseArgs } from "../../../src/cli/args.ts";
import { hasExplicitSessionDir, resolveSessionDir } from "../../../src/cli/startup.ts";
import { resolveTuiStartupTarget } from "../../../src/cli/tui-startup.ts";
import { InProcessConnector } from "../../../src/client/in-process-connector.ts";
import { APP_NAME, ENV_SESSION_DIR } from "../../../src/config.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { runInTerminalView } from "../../../src/modes/interactive/terminal-host.ts";
import { parseResumeHint } from "../../utilities/resume-hint.ts";
import { createTuiHarness, type TuiHarness } from "../tui-harness.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function quit(harness: TuiHarness, tuiMode: TuiMode, ref: SessionReference, connector?: InProcessConnector) {
	const launchCwd = process.cwd();
	const terminal = new VirtualTerminal();
	const writes = vi.spyOn(terminal, "write");
	const finish = vi.fn();
	const view = {
		terminal,
		env: process.env,
		disconnected: new AbortController().signal,
		finished: Promise.resolve(),
		finish,
		foreground: async () => "failed" as const,
	};
	return runInTerminalView(view, async () => {
		const tui = await harness.startMode({
			tuiMode,
			connector,
			connect: false,
			programResumeToken: "resume-token-for-tests-2098",
		});
		// The fixture's ui is a forwarding proxy; observe the renderer it calls.
		const { renderer } = tui.mode as unknown as { renderer: TUI };
		const reports = vi.spyOn(renderer, "setProgramResume");
		await tui.connect();
		if (!connector) {
			expect(await tui.resume(ref)).toEqual({ cancelled: false, sessionId: ref.sessionId });
		}
		expect(await tui.store.client.query("conversation_info")).toMatchObject({
			id: ref.sessionId,
			sessionDir: ref.sessionDirectory,
			defaultSessionDir: true,
		});
		await vi.waitFor(() => expect(reports.mock.lastCall?.[0]?.argv.at(-1)).toBe(ref.sessionId));
		const report = reports.mock.lastCall?.[0];
		if (!report) throw new Error("No program resume report");
		await tui.submit("/quit");
		expect(reports).toHaveBeenLastCalledWith(undefined);
		expect(finish).toHaveBeenCalledExactlyOnceWith(0);
		const output = stripVTControlCharacters(writes.mock.calls.map(([text]) => text).join(""));
		const hint = /^To resume this session: (.+)$/m.exec(output)?.[1];
		if (!hint) throw new Error(`Missing quit hint: ${output}`);
		expect(/^(?:in Git Bash, )?from /.test(hint)).toBe(report.cwd !== launchCwd);
		return [parseResumeHint(hint, launchCwd), report];
	});
}

async function replay({ cwd, argv }: Pick<ProgramResume, "cwd" | "argv">, agentDir: string) {
	expect(argv[0]).toBe(APP_NAME);
	const parsed = parseArgs(argv.slice(1));
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true, profile: parsed.profile });
	const sessionDir = resolveSessionDir(parsed, settingsManager);
	const confirm = vi.fn(async () => false);
	const startup = await resolveTuiStartupTarget(parsed, {
		cwd,
		agentDir,
		settingsManager,
		sessionDir,
		newSessionDir: hasExplicitSessionDir(parsed) ? sessionDir : undefined,
		confirm,
	});
	expect(confirm).not.toHaveBeenCalled();
	return startup;
}

describe.each(["regular", "fullscreen"] as const)("#2098 terminal resume (%s)", (tuiMode) => {
	describe.each(["local", "other project"])("%s", (location) => {
		it.each([
			["generated", undefined],
			["named", "draft"],
			["JSONL", "task.jsonl"],
		] as const)("reopens the stored session with a %s ID", async (_kind, id) => {
			const previous = process.cwd();
			vi.stubEnv(ENV_SESSION_DIR, undefined);
			const harness = await createTuiHarness();
			try {
				process.chdir(harness.startup.cwd);
				const local = location === "local";
				const cwd = local ? process.cwd() : join(process.cwd(), "B's project");
				const agentDir = harness.tempDir;
				if (!local) {
					const otherStore = join(cwd, "empty store");
					mkdirSync(join(cwd, ".volt"), { recursive: true });
					mkdirSync(otherStore);
					writeFileSync(join(cwd, ".volt", "settings.json"), JSON.stringify({ sessionDir: otherStore }));
					const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
					expect(resolveSessionDir(parseArgs([]), settings)).toBe(otherStore);
				}
				const manager = await SessionManager.create(cwd, harness.sessionDir, { id });
				const ref = manager.getSessionRef();
				await manager.closePersistence();
				if (!ref) throw new Error("The target is not stored");
				const expected = {
					target: { kind: "session", sessionId: ref.sessionId, sessionDir: ref.sessionDirectory },
					cwd,
				};
				const jsonl = id === "task.jsonl";
				const checkQuit = async (connector?: InProcessConnector) => {
					const outputs = await quit(harness, tuiMode, ref, connector);
					for (const output of outputs) {
						expect(output.cwd).toBe(cwd);
						expect(output.argv).toEqual([
							APP_NAME,
							...(!local || jsonl ? ["--session-dir", ref.sessionDirectory] : []),
							jsonl ? "--session-id" : "--session",
							ref.sessionId,
						]);
						expect(await replay(output, agentDir)).toEqual(expected);
					}
				};
				await checkQuit();
				if (!local && jsonl) {
					// After following the hint once, B is local but still defaults to a different store.
					process.chdir(cwd);
					const opened = await harness.host.open({ kind: "session", ref });
					if (opened.cancelled) throw new Error("Could not reopen the resolved session");
					const connector = InProcessConnector.start({ host: harness.host, conversation: opened.conversation });
					try {
						await checkQuit(connector);
					} finally {
						await connector.dispose();
					}
				}
			} finally {
				process.chdir(previous);
				await harness.cleanup();
			}
		});
	});
});
