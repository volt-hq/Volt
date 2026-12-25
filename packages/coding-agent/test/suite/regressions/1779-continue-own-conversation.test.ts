/**
 * #1779: `volt -c` continues the user's own latest conversation of a directory,
 * also when a subagent's conversation there was written later.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { resolveTuiStartupTarget, type TuiStartupExit, type TuiStartupTarget } from "../../../src/cli/tui-startup.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import { restoreStdout } from "../../../src/core/output-guard.ts";
import { type NewSessionOptions, SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { main } from "../../../src/main.ts";
import { createSessionManagerTestOwner } from "../../session-manager-owner.ts";
import { type SeedLogBuild, seedSession } from "../../utilities/seed-log.ts";

const START = Date.parse("2026-08-31T12:00:00.000Z");
const MINUTE = 60_000;

const managerOwner = createSessionManagerTestOwner();
let root: string;
let agentDir: string;
let project: string;

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1779-")));
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(project);
	vi.stubEnv("HOME", root);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(ENV_SESSION_DIR, undefined);
	managerOwner.start();
});

afterEach(async () => {
	await managerOwner.drain();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** A session of the project whose first entry was written `minute` minutes in. Its writer stays open. */
async function openSession(minute: number, build: SeedLogBuild, options?: NewSessionOptions): Promise<SessionManager> {
	const manager = await SessionManager.create(project, undefined, options);
	await seedSession(manager, build, { at: START + minute * MINUTE });
	return manager;
}

/** {@link openSession}, closed again. */
async function storedSession(
	minute: number,
	build: SeedLogBuild,
	options?: NewSessionOptions,
): Promise<SessionReference> {
	const manager = await openSession(minute, build, options);
	await manager.closePersistence();
	return manager.getSessionRef()!;
}

/** The user's own conversation, which started a subagent. */
function ownSession(minute = 0): Promise<SessionReference> {
	return storedSession(minute, (seed) => seed.user("my own question").assistant("I started a subagent"));
}

function startupTarget(...args: string[]): Promise<TuiStartupTarget | TuiStartupExit> {
	return resolveTuiStartupTarget(parseArgs(args), {
		cwd: project,
		sessionDir: undefined,
		newSessionDir: undefined,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		confirm: async () => false,
	});
}

function resumed(ref: SessionReference): TuiStartupTarget {
	return {
		target: { kind: "session", sessionId: ref.sessionId, sessionDir: ref.sessionDirectory },
		cwd: project,
	};
}

describe("#1779 volt -c continues the user's own conversation", () => {
	it("while a subagent that wrote later is still running", async () => {
		const own = await ownSession();
		await openSession(
			10,
			(seed) =>
				seed.user("hold the audit").assistant("Looking.", {
					toolCalls: [{ type: "toolCall", id: "hold", name: "bash", arguments: { command: "sleep 900" } }],
				}),
			{ origin: "subagent", parentSession: own },
		);

		expect(await startupTarget("-c")).toEqual(resumed(own));
	});

	it.each([
		["was cancelled", "aborted"],
		["completed", "stop"],
		["failed", "error"],
	] as const)("after a subagent that wrote later %s", async (_outcome, stopReason) => {
		const own = await ownSession();
		await storedSession(10, (seed) => seed.user("audit").assistant("Last words", { stopReason }), {
			origin: "subagent",
			parentSession: own,
		});

		expect(await startupTarget("-c")).toEqual(resumed(own));
	});

	it("when a subagent's own subagent wrote last", async () => {
		const own = await ownSession();
		const child = await storedSession(10, (seed) => seed.user("audit").assistant("Delegating"), {
			origin: "subagent",
			parentSession: own,
		});
		await storedSession(20, (seed) => seed.user("audit one file").assistant("Done"), {
			origin: "subagent",
			parentSession: child,
		});

		expect(await startupTarget("-c")).toEqual(resumed(own));
	});

	it.each([
		["with messages", true],
		["without messages", false],
	])("when a subagent's session %s has later pending input", async (_messages, hasMessages) => {
		const own = await ownSession();
		await storedSession(
			10,
			(seed) => {
				if (hasMessages) seed.user("audit").assistant("Waiting");
				seed.clientInput("pending", "prompt", { message: "go on" });
			},
			{ origin: "subagent", parentSession: own },
		);

		expect(await startupTarget("-c")).toEqual(resumed(own));
	});

	it("also with -p -c and SessionManager.continueRecent", async () => {
		const own = await ownSession();
		await storedSession(10, (seed) => seed.user("audit").assistant("Done"), {
			origin: "subagent",
			parentSession: own,
		});

		expect(await startupTarget("-c")).toEqual(resumed(own));

		const continued = await SessionManager.continueRecent(project);
		expect(continued.getSessionRef()).toEqual(own);
		await continued.closePersistence();

		const open = vi.mocked(SessionManager.open);
		open.mockClear();
		await runPrint("--continue", "hi");
		expect(open.mock.calls.map(([ref]) => ref.sessionId)).toEqual([own.sessionId]);
	});

	it("starts a new conversation when the directory holds only subagents'", async () => {
		const stored = [
			await storedSession(0, (seed) => seed.user("audit").assistant("Done"), { origin: "subagent" }),
			await storedSession(10, (seed) => seed.clientInput("pending", "prompt", { message: "go on" }), {
				origin: "subagent",
			}),
		];

		expect(await startupTarget("-c")).toEqual({ target: { kind: "new" }, cwd: project });

		const continued = await SessionManager.continueRecent(project);
		expect(stored.map((ref) => ref.sessionId)).not.toContain(continued.getSessionId());
		expect(continued.getHeader()?.origin).toBeUndefined();
	});

	it("keeps choosing the user's latest conversation, or one with later pending input", async () => {
		const older = await openSession(0, (seed) => seed.user("older").assistant("Done"));
		const newer = await ownSession(10);
		await storedSession(60, (seed) => seed.user("audit").assistant("Done"), {
			origin: "subagent",
			parentSession: newer,
		});

		expect(await startupTarget("-c")).toEqual(resumed(newer));

		await seedSession(older, (seed) => seed.clientInput("pending", "prompt", { message: "go on" }), {
			at: START + 20 * MINUTE,
		});
		expect(await startupTarget("-c")).toEqual(resumed(older.getSessionRef()!));
	});
});

it("#1779 a subagent's conversation is still listed, opened by --session, and forked by --fork", async () => {
	const own = await ownSession();
	const child = await storedSession(10, (seed) => seed.user("audit").assistant("Done"), {
		origin: "subagent",
		parentSession: own,
	});

	// The list the `/resume` and `volt -r` pickers show.
	expect((await SessionManager.list(project)).map((session) => session.id)).toEqual([child.sessionId, own.sessionId]);
	expect(await startupTarget("--session", child.sessionId)).toEqual(resumed(child));
	expect(await startupTarget("--fork", child.sessionId)).toEqual({
		target: { kind: "fork", source: { sessionId: child.sessionId, sessionDir: child.sessionDirectory } },
		cwd: project,
	});
});

/** Run `volt -p` in the project. Without a model it ends once it has opened its session. */
async function runPrint(...args: string[]): Promise<void> {
	vi.stubEnv("VOLT_PROFILE", "");
	vi.stubEnv("VOLT_OFFLINE", "1");
	vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
	const previousCwd = process.cwd();
	const previousExitCode = process.exitCode;
	const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	try {
		process.chdir(project);
		Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
		await main(["--print", ...args]);
	} finally {
		restoreStdout();
		stopThemeWatcher();
		process.chdir(previousCwd);
		process.exitCode = previousExitCode;
		if (stdinDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
}
