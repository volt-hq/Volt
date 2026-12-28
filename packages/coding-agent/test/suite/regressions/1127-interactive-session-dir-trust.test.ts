/**
 * #1127: an interactive TUI's conversations use a trusted project's
 * `sessionDir`. A new conversation's worker creates its log only once it
 * decided the project's trust, and reports it; before a lookup of a stored
 * one, a worker decides that trust first (`project_trust_preflight`), and the
 * TUI's later opens reuse the decision. An untrusted project's store is never
 * created.
 */

import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectThrough } from "../../../src/client/conversation-connector.ts";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { projectTrustPath } from "../../../src/core/project-trust.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { findStoredSessionLocation } from "../../../src/daemon/workspace-sessions.ts";
import { DaemonConnector, type DaemonConnectorDaemon } from "../../../src/modes/interactive/daemon-connector.ts";
import { type ProjectTrustHookAnswer, projectTrustHook } from "../../fixtures/project-trust-extension.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const PROJECT_TRUST_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/project-trust-extension.ts", import.meta.url)),
);
const TRUST_PROMPT = /^Trust project folder\?/;

const cleanups: Array<() => Promise<unknown> | unknown> = [];

beforeEach(() => {
	const hook = projectTrustHook();
	hook.answers.clear();
	hook.calls.splice(0);
});

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => undefined);
});

async function startHarness(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ workerExtensions: [PROJECT_TRUST_EXTENSION_PATH] });
	cleanups.push(() => harness.dispose());
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
	return harness;
}

/**
 * A project in the harness's workspace whose settings name a store of its own, absolute or, given `relativeStore`,
 * relative (to the project, not the workspace root its worker runs in).
 */
function project(
	harness: DaemonHarness,
	name: string,
	answer?: ProjectTrustHookAnswer,
	relativeStore?: string,
): { readonly cwd: string; readonly store: string } {
	const cwd = join(harness.workspacePath, name);
	mkdirSync(join(cwd, ".volt"), { recursive: true });
	// The worker runs the conversation in its directory's real path.
	const store =
		relativeStore === undefined
			? join(harness.workspacePath, `${name}-sessions`)
			: join(realpathSync.native(cwd), relativeStore);
	writeFileSync(join(cwd, ".volt", "settings.json"), `${JSON.stringify({ sessionDir: relativeStore ?? store })}\n`);
	const trustPath = projectTrustPath(harness.agentDir, cwd);
	if (trustPath === undefined) throw new Error("The project has no trust path");
	if (answer !== undefined) projectTrustHook().answers.set(trustPath, answer);
	return { cwd, store };
}

function harnessDaemon(agentDir: string): DaemonConnectorDaemon {
	return {
		ensure: async () => ({ ...(await probeDaemon(agentDir)), spawned: false }),
		probe: (dir) => probeDaemon(dir),
		waitForExit: async () => "exited",
		isServiceProcess: async () => false,
	};
}

/** A TUI connector in `cwd`, given the store `sessionDir` it resolved (as from the user settings). */
function connector(harness: DaemonHarness, cwd: string, sessionDir?: string): DaemonConnector {
	const tui = new DaemonConnector({
		agentDir: harness.agentDir,
		spawn: { env: {}, config: {}, cwd, persist: true, session: {} },
		daemon: harnessDaemon(harness.agentDir),
		...(sessionDir === undefined ? {} : { sessionDir }),
	});
	cleanups.push(() => tui.dispose());
	return tui;
}

/** Answers the trust prompt with `label`, recording every question. */
function pick(label: string, asked: HostPromptRequest[]) {
	return async (request: HostPromptRequest): Promise<HostResponse | undefined> => {
		asked.push(request);
		return request.kind === "select" && TRUST_PROMPT.test(request.title) ? { value: label } : undefined;
	};
}

async function stored(directory: string, sessionId: string | undefined): Promise<boolean> {
	if (sessionId === undefined) throw new Error("The client is on no conversation");
	return (await findStoredSessionLocation(directory, sessionId)) !== undefined;
}

describe("#1127 an interactive TUI's new conversation", () => {
	it("is created in a trusted project's store, which the open reports", async () => {
		const harness = await startHarness();
		const trusted = project(harness, "trusted", "yes");
		const tui = await harness.connect("tui");
		const opened = await openDaemonConversation(tui, {
			target: { kind: "new" },
			spawn: { env: {}, config: {}, cwd: trusted.cwd, persist: true, session: {} },
			clientKey: "tui",
		});
		cleanups.push(() => opened.transport.close());
		expect(opened.opened).toMatchObject({ selection: "created", sessionDir: trusted.store });
		expect(await stored(trusted.store, opened.opened.sessionId)).toBe(true);
		expect(await stored(getDefaultSessionDirPath(harness.agentDir), opened.opened.sessionId)).toBe(false);
	}, 60_000);

	it("creates a new --session-id in the trusted store despite a removed checkout's default-store namesake", async () => {
		const harness = await startHarness();
		const trusted = project(harness, "trusted", "yes");
		const directory = getDefaultSessionDirPath(harness.agentDir);
		const removed = join(harness.agentDir, "worktrees", "old", "release");
		const old = await SessionManager.create(removed, directory);
		const sessionId = old.getSessionId();
		await old.closePersistence();
		const tui = connector(harness, trusted.cwd);
		expect(await tui.preflightProjectTrust(trusted.cwd)).toBe(trusted.store);
		tui.start({ target: { kind: "new", sessionId }, cwd: trusted.cwd });
		const client = await connectThrough(tui, {});
		cleanups.push(() => client.stop());
		expect(client.conversation).toBe(sessionId);
		expect((await findStoredSessionLocation(trusted.store, sessionId))?.cwd).toBe(trusted.cwd);
		expect((await findStoredSessionLocation(directory, sessionId))?.cwd).toBe(removed);
	}, 60_000);

	it("is created in a trusted project's relative store under its own directory, not the worker's", async () => {
		const harness = await startHarness();
		const trusted = project(harness, "relative", "yes", join(".volt", "sessions"));
		const tui = await harness.connect("tui");
		const opened = await openDaemonConversation(tui, {
			target: { kind: "new" },
			spawn: { env: {}, config: {}, cwd: trusted.cwd, persist: true, session: {} },
			clientKey: "tui",
		});
		cleanups.push(() => opened.transport.close());
		expect(opened.opened).toMatchObject({ selection: "created", sessionDir: trusted.store });
		expect(await stored(trusted.store, opened.opened.sessionId)).toBe(true);
		expect(existsSync(join(harness.workspacePath, ".volt", "sessions"))).toBe(false);
	}, 60_000);

	it("is created in the user's store for an untrusted project, whose own store is never created", async () => {
		const harness = await startHarness();
		const untrusted = project(harness, "untrusted", "no");
		const tui = connector(harness, untrusted.cwd);
		tui.start({ target: { kind: "new" }, cwd: untrusted.cwd });
		const client = await connectThrough(tui, {});
		cleanups.push(() => client.stop());
		expect(await stored(getDefaultSessionDirPath(harness.agentDir), client.conversation)).toBe(true);
		expect(existsSync(untrusted.store)).toBe(false);
	}, 60_000);

	it("leads the TUI's moves to a trusted project's store, not the user settings' store", async () => {
		const harness = await startHarness();
		const trusted = project(harness, "moves", "yes");
		const userStore = join(harness.workspacePath, "user-sessions");
		const storedSession = await SessionManager.create(trusted.cwd, trusted.store);
		const storedId = storedSession.getSessionId();
		await storedSession.logWriter.appendMessage({ role: "user", content: "stored in the project", timestamp: 1 });
		await storedSession.closePersistence();

		const tui = connector(harness, trusted.cwd, userStore);
		tui.start({ target: { kind: "new" }, cwd: trusted.cwd });
		const client = await connectThrough(tui, {});
		cleanups.push(() => client.stop());
		expect(await stored(trusted.store, client.conversation)).toBe(true);

		const accepted = await client.intent("switch_session", { sessionId: storedId });
		expect(accepted.conversation).toBe(storedId);
		await vi.waitFor(
			() => {
				expect(client.moving).toBeUndefined();
				expect(client.conversation).toBe(storedId);
			},
			{ timeout: 15_000 },
		);
		await client.caughtUp();
		const texts = client.state.entries.flatMap((entry) =>
			entry.type === "message" && entry.payload?.message.role === "user" ? [entry.payload.message.content] : [],
		);
		expect(texts).toEqual(["stored in the project"]);
		expect(existsSync(userStore)).toBe(false);
	}, 90_000);
});

describe("#1127 the trust a TUI's lookup waits for", () => {
	it("leads to a trusted project's store, and the TUI's open reuses the decision", async () => {
		const harness = await startHarness();
		const asked = project(harness, "asked");
		const questions: HostPromptRequest[] = [];
		const answer = pick("Trust (this session only)", questions);
		const tui = connector(harness, asked.cwd);
		expect(await tui.preflightProjectTrust(asked.cwd, { askHostRequest: answer })).toBe(asked.store);
		expect(questions).toHaveLength(1);
		// The preflight's worker hosted nothing, and is gone.
		await vi.waitFor(async () => expect((await harness.status()).workers).toEqual([]), { timeout: 30_000 });

		tui.start({ target: { kind: "new" }, cwd: asked.cwd });
		const client = await connectThrough(tui, { askHostRequest: answer });
		cleanups.push(() => client.stop());
		expect(questions).toHaveLength(1);
		expect((await client.query("conversation_info")).projectTrusted).toBe(true);
		expect(await stored(asked.store, client.conversation)).toBe(true);
	}, 90_000);

	it("leads to the user's store for an untrusted project, reading or creating nothing of its own", async () => {
		const harness = await startHarness();
		const refused = project(harness, "refused");
		const questions: HostPromptRequest[] = [];
		const tui = connector(harness, refused.cwd);
		expect(
			await tui.preflightProjectTrust(refused.cwd, {
				askHostRequest: pick("Do not trust (this session only)", questions),
			}),
		).toBe(getDefaultSessionDirPath(harness.agentDir));
		expect(questions).toHaveLength(1);
		expect(existsSync(refused.store)).toBe(false);
	}, 60_000);
});
