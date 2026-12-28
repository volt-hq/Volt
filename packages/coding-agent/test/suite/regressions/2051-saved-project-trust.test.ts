/** #2051: /trust saves a decision, not a change to a conversation still open in its worker. */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionReference } from "../../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { getWorktreeCheckoutPath } from "../../../src/daemon/worktree-manager.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { writeDaemonStateFile } from "../../utilities/iroh-host-state.ts";
import { createDaemonHarness } from "../daemon-harness.ts";
import { choose, createTuiHarness, renderedScreen, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
const UNCONFIRMED = "Volt hasn't confirmed project trust for this conversation.";
const WARNING = "Project .volt resources and packages are ignored.";
const SAVED = "Trust is already saved";
const SAVE = "Use /trust";
const WAIT = { timeout: 30_000 };

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function writeProject(cwd: string): void {
	const dir = join(cwd, ".volt");
	mkdirSync(join(dir, "prompts"), { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ profiles: { review: {} } }));
	writeFileSync(join(dir, "prompts", "project-only.md"), "Review the project.");
}

function expectRoutes(text: string): void {
	const message = text.replace(/\s+/g, " ");
	expect(message).toContain("This conversation keeps its current trust");
	expect(message).toContain("even if you quit and reattach");
	expect(message).toContain("fresh conversation, run volt in this project without resuming");
	expect(message).toContain("For a saved conversation, detach all clients and wait for the worker to release it");
	expect(message).toContain("normally after 30 idle minutes with no work running");
	expect(message).toContain("Then run volt -r from your shell to reopen it");
	expect(message).toContain(
		"If trust selects a different sessionDir, add --session-dir <original-directory> to use the original store",
	);
	expect(message).toContain("In either case, Volt checks trust again");
	expect(message).toContain("uses the saved decision when trust is needed and no override or extension decides first");
	expect(message).not.toMatch(/restart|\/clear|\/reload|--continue/i);
}

function expectNoWarning(screen: string): void {
	expect(screen).not.toContain(UNCONFIRMED);
	expect(screen.replace(/\s+/g, " ")).not.toContain(WARNING);
	expect(screen).not.toContain(SAVED);
}

function expectResumeWarning(screen: string, warning: string): void {
	const text = screen.replace(/\s+/g, " ");
	expect(text.split(warning)).toHaveLength(2);
	expect(text.indexOf(warning)).toBeGreaterThan(text.indexOf("Original answer"));
	expect(text.indexOf(warning)).toBeLessThan(text.indexOf("Resumed session"));
	if (warning === UNCONFIRMED) expect(text).not.toMatch(/saved|\/trust|not trusted|untrusted|ignored/i);
	else expect(text).not.toContain(UNCONFIRMED);
}

function expectSavedWarning(screen: string): void {
	expect(screen).not.toContain(UNCONFIRMED);
	expect(screen).toContain(SAVED);
	expect(screen).toContain("still untrusted");
	expect(screen.replace(/\s+/g, " ")).toContain(WARNING);
	expect(screen).not.toContain("/trust");
	expectRoutes(screen);
}

async function save(tui: TuiModeFixture, option: "Trust" | "Trust parent folder" | "Do not trust"): Promise<void> {
	await tui.submit("/trust");
	await choose(tui, option);
	const saved = `Saved trust decision: ${option === "Do not trust" ? "untrusted" : "trusted"}.`;
	const screen = await waitForScreen(tui, saved);
	expectRoutes(screen.slice(screen.indexOf(saved)));
}

async function expectProject(tui: TuiModeFixture, trusted: boolean): Promise<void> {
	const { client } = tui.store;
	expect((await client.query("conversation_info")).projectTrusted).toBe(trusted);
	expect((await client.query("settings")).profiles).toEqual(trusted ? ["review"] : []);
	const { promptTemplates } = await client.query("resources");
	expect(promptTemplates.some(({ name }) => name === "project-only")).toBe(trusted);
}

/** Let the terminal draw the history, warning and resume notice before it knows the destination scope. */
async function resumeBeforeScope(tui: TuiModeFixture, original: SessionReference, failScope = false): Promise<string> {
	const { client } = tui.store;
	const release = Promise.withResolvers<void>();
	const query = client.query.bind(client);
	const spy = vi.spyOn(client, "query").mockImplementation((async (...request: Parameters<typeof query>) => {
		const answer = await query(...request);
		if (request[0] === "settings" && tui.store.conversation === original.sessionId) {
			await release.promise;
			if (failScope) throw new Error("Settings unavailable");
		}
		return answer;
	}) as typeof client.query);
	try {
		expect(await tui.resume(original)).toMatchObject({ cancelled: false, sessionId: original.sessionId });
		const pending = await waitForScreen(tui, "Original answer", "Resumed session");
		expectResumeWarning(pending, UNCONFIRMED);
		if (failScope) {
			release.resolve();
			const mode = tui.mode as unknown as { waitForSettings(): Promise<void> };
			await mode.waitForSettings();
			// Keep settings unavailable through the redraw: a watcher can trigger another lookup after resume.
			await tui.submit("/session");
			expectResumeWarning(
				await waitForScreen(tui, "Session Info", "Original answer", "Resumed session"),
				UNCONFIRMED,
			);
		}
		return pending;
	} finally {
		release.resolve();
		spy.mockRestore();
	}
}

async function project(tuiMode: TuiMode) {
	const daemon = await createDaemonHarness();
	cleanups.push(() => daemon.dispose());
	const { agentDir, workspacePath: cwd } = daemon;
	writeProject(cwd);
	const store = new ProjectTrustStore(agentDir);
	const host = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
	cleanups.push(() => host.cleanup());

	async function open(options: { sessionId?: string; refuseOnce?: boolean; ephemeral?: boolean } = {}) {
		const { sessionId, ephemeral } = options;
		const connector = new DaemonConnector({
			agentDir,
			startup: { target: sessionId ? { kind: "session", sessionId } : { kind: "new" }, cwd },
			spawn: { env: {}, config: ephemeral ? { trust: false } : {}, cwd, persist: !ephemeral, session: {} },
			daemon: {
				ensure: async () => ({ ...(await probeDaemon(agentDir)), spawned: false }),
				probe: (dir) => probeDaemon(dir),
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		cleanups.push(() => connector.dispose());
		const tui = await host.startMode({ connector, connect: false, tuiMode, columns: 110, rows: 40 });
		vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
		if (options.refuseOnce) {
			await connector.preflightProjectTrust(cwd, {
				askHostRequest: async (request) =>
					request.kind === "select" ? { value: "Do not trust (this session only)" } : undefined,
			});
		}
		await tui.connect();
		cleanups.push(() => tui.store.client.stop());
		return tui;
	}

	async function detach(tui: TuiModeFixture, id: string) {
		await tui.store.client.stop();
		await vi.waitFor(
			() => expect(daemon.workers.runtimeStates(daemon.workspaceName).get(id)?.runtimeState).toBe("detached"),
			WAIT,
		);
	}
	return { daemon, cwd, store, open, detach };
}

describe.each(["regular", "fullscreen"] as const)("#2051 saved trust in %s mode", (mode) => {
	it.each(["Trust", "Trust parent folder"] as const)(
		"applies %s on a fresh open or after release, not on reattach",
		async (grant) => {
			const { daemon, cwd, store, open, detach } = await project(mode);
			daemon.faux.setResponses([fauxAssistantMessage("Remembered answer")]);
			const first = await open({ refuseOnce: true });
			expect(store.getEntry(cwd)).toBeNull();
			const warning = await renderedScreen(first);
			expect(warning).toContain(SAVE);
			expect(warning).not.toContain(SAVED);
			await expectProject(first, false);
			await first.store.client.promptAndWait("Remember this question", { timeoutMs: WAIT.timeout });
			const { id } = await first.store.client.query("conversation_info");
			const worker = async () =>
				(await daemon.status()).workers.find((item) => item.sessionIds.includes(id))?.workerId;
			const original = await worker();
			expect(original).toBeDefined();
			const retention = (await daemon.status()).remotePolicy.detachedRuntimeTtlMs;
			await save(first, grant);
			expect(store.getEntry(cwd)).toEqual({ decision: true, path: grant === "Trust" ? cwd : dirname(cwd) });
			await expectProject(first, false);
			expect(await worker()).toBe(original);
			expect((await daemon.status()).remotePolicy.detachedRuntimeTtlMs).toBe(retention);

			await detach(first, id);
			const retained = await open({ sessionId: id });
			expect(retained.store.conversation).toBe(id);
			expect(await worker()).toBe(original);
			await expectProject(retained, false);
			expectSavedWarning(await waitForScreen(retained, "Remembered answer"));

			const fresh = await open();
			expect(fresh.store.conversation).not.toBe(id);
			await expectProject(fresh, true);
			const screen = await renderedScreen(fresh);
			expectNoWarning(screen);
			expect(screen).not.toContain("Remembered answer");

			await detach(retained, id);
			await daemon.workers.closeConversation(daemon.workspaceName, id, "retention");
			await vi.waitFor(async () => expect(await worker()).toBeUndefined(), WAIT);
			const reopened = await open({ sessionId: id });
			expect(reopened.store.conversation).toBe(id);
			await expectProject(reopened, true);
			expectNoWarning(await waitForScreen(reopened, "Remember this question", "Remembered answer"));

			await save(fresh, "Do not trust");
			expect(store.getEntry(cwd)).toEqual({ decision: false, path: cwd });
			await expectProject(fresh, true);
			const refused = await open();
			await expectProject(refused, false);
			const refusal = await renderedScreen(refused);
			expect(refusal).toContain(SAVE);
			expect(refusal).not.toContain(SAVED);
		},
		90_000,
	);

	it.each([false, true])(
		"updates the warning in place when resuming in the same untrusted project (grant saved: %s)",
		async (saved) => {
			const { daemon, open, store, cwd } = await project(mode);
			const original = await daemon.createSession();
			const tui = await open({ sessionId: original.sessionId, refuseOnce: true });
			const { client } = tui.store;
			daemon.faux.setResponses([fauxAssistantMessage("Original answer")]);
			await client.promptAndWait("Original question", { timeoutMs: WAIT.timeout });
			await tui.submit("/clear");
			await waitForScreen(tui, "New session started");
			await expectProject(tui, false);
			if (saved) store.set(cwd, true);

			await resumeBeforeScope(tui, original);
			const screen = await waitForScreen(tui, "Original answer", saved ? SAVED : SAVE, "Resumed session");
			expectResumeWarning(screen, WARNING);
			expectResumeWarning(tui.terminal.getScrollBuffer().join("\n"), WARNING);
			if (saved) expectSavedWarning(screen);
			else expect(screen).not.toContain(SAVED);
			await expectProject(tui, false);
		},
		60_000,
	);

	it.each(["succeeds", "fails"])(
		"resumes a retained trusted conversation when the scope lookup %s",
		async (lookup) => {
			const { daemon, cwd, store, open, detach } = await project(mode);
			store.set(cwd, true);
			const original = await daemon.createSession();
			const first = await open({ sessionId: original.sessionId });
			daemon.faux.setResponses([fauxAssistantMessage("Original answer")]);
			await first.store.client.promptAndWait("Original question", { timeoutMs: WAIT.timeout });
			await save(first, "Do not trust");
			await expectProject(first, true);
			await detach(first, original.sessionId);

			const tui = await open();
			await expectProject(tui, false);
			await waitForScreen(tui, WARNING, SAVE);
			const pending = await resumeBeforeScope(tui, original, lookup === "fails");
			await expectProject(tui, true);
			if (lookup === "fails") return;
			// Only the warning and its blank line disappear, not the resume notice's own spacing.
			const gap = (text: string) =>
				text.slice(text.indexOf("Original answer"), text.indexOf("Resumed session")).split("\n").length;
			await vi.waitFor(async () => {
				expectNoWarning(await renderedScreen(tui));
				const written = tui.terminal.getScrollBuffer().join("\n");
				expectNoWarning(written);
				expect(written).toContain("Original answer");
				expect(written).toContain("Resumed session");
				expect(gap(written)).toBe(gap(pending) - 2);
			}, WAIT);
		},
		60_000,
	);

	it("qualifies the reopening route even with --no-session --no-approve", async () => {
		const { open, store, cwd } = await project(mode);
		store.set(cwd, true);
		const tui = await open({ ephemeral: true });
		expect((await tui.store.client.query("conversation_info")).persisted).toBe(false);
		expectSavedWarning(await renderedScreen(tui));
		await save(tui, "Trust");
		await expectProject(tui, false);
	}, 60_000);
});

describe("#2051 trust warnings when the TUI already has the host's display settings", () => {
	async function untrusted(cwd?: string) {
		const harness = await createTuiHarness({ globalSettings: { quietStartup: true }, startup: { cwd } });
		cleanups.push(() => harness.cleanup());
		vi.spyOn(harness.startup.session.settingsManager, "isProjectTrusted").mockReturnValue(false);
		return harness;
	}

	it("does not warn when there are no resources to ignore", async () => {
		const harness = await untrusted();
		expectNoWarning(await renderedScreen(await harness.startMode()));
	});

	it("keeps the TUI usable without claiming a saved decision when the store is unreadable", async () => {
		const harness = await untrusted();
		writeProject(harness.startup.cwd);
		writeFileSync(join(harness.tempDir, "trust.json"), "{broken");
		const tui = await harness.startMode();
		const screen = await renderedScreen(tui);
		expect(screen).toContain(WARNING);
		expect(screen).not.toMatch(/saved|\/trust/i);
		await tui.submit("/session");
		await waitForScreen(tui, "Session Info");
	});

	it.each([true, false])(
		"looks up only the workspace's trust for a managed checkout (recorded: %s)",
		async (recorded) => {
			const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-2051-")));
			cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
			const repo = join(dir, "repo");
			mkdirSync(repo);
			const checkout = getWorktreeCheckoutPath(dir, repo, "topic");
			writeProject(checkout);
			if (recorded) {
				await writeDaemonStateFile(dir, {
					workspaces: [{ name: "ws", path: repo }],
					worktrees: [
						{ id: "topic", workspaceName: "ws", path: checkout, branch: "topic", createdAt: 1, sessionIds: [] },
					],
				});
			}
			new ProjectTrustStore(dir).set(recorded ? repo : checkout, true);
			const harness = await untrusted(checkout);
			const tui = await harness.startMode({ connect: false, columns: 110, rows: 40 });
			vi.stubEnv("VOLT_CODING_AGENT_DIR", dir);
			await tui.connect();
			const screen = await renderedScreen(tui);
			expect(screen.replace(/\s+/g, " ")).toContain(WARNING);
			if (recorded) expectSavedWarning(screen);
			else {
				expect(screen).not.toMatch(/saved|\/trust/i);
				await tui.submit("/session");
				await waitForScreen(tui, "Session Info");
			}
		},
	);
});
