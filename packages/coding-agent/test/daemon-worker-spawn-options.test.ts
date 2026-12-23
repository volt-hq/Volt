/**
 * A TUI's spawn options (Phase 7 slice 7): the CLI's arguments as the closed
 * `WorkerSpawnOptions`, checked by the daemon, put in canonical form, and
 * keyed by what a worker runs every conversation with.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { createWorkerSpawnOptions } from "../src/cli/worker-options.ts";
import { projectTrustPath, resolveConversationProjectTrust } from "../src/core/project-trust.ts";
import { resolveConfigValue } from "../src/core/resolve-config-value.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import type { WorkerSpawnSpec } from "../src/daemon/control-protocol.ts";
import { sensitiveDirectoryReason } from "../src/daemon/sensitive-directory.ts";
import { workerEnvironment } from "../src/daemon/worker-launcher.ts";
import {
	checkWorkerSpawnOptions,
	differingSpawnOnlyOptions,
	normalizeWorkerAgentConfig,
	splitWorkerEnvironment,
	type WorkerCompatibility,
	workerCompatibilityKey,
} from "../src/daemon/worker-spawn-options.ts";
import { spawnProcessSync } from "../src/utils/child-process.ts";
import { withConversationEnvironment } from "../src/utils/conversation-environment.ts";
import { getShellEnv } from "../src/utils/shell.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A directory whose project holds resources that need trust (its `.volt/settings.json`). */
function projectNeedingTrust(root: string, name: string): string {
	const project = join(root, name);
	mkdirSync(join(project, ".volt"), { recursive: true });
	writeFileSync(join(project, ".volt", "settings.json"), "{}\n");
	return project;
}

const REF = { sessionDirectory: "/sessions", storeId: "store", sessionId: "s-1", sessionGeneration: "gen" };

function tuiSpec(
	overrides: Partial<Extract<WorkerSpawnSpec, { origin: "tui" }>> = {},
): Extract<WorkerSpawnSpec, { origin: "tui" }> {
	return {
		workerId: "w-1",
		origin: "tui",
		workspace: { name: "volt", path: "/work/volt", generation: 1 },
		session: REF,
		cwd: "/work/volt",
		root: "/work/volt",
		projectCwd: "/work/volt",
		config: { extensions: ["/ext/a.ts"], tools: ["read"] },
		sessionOptions: {},
		clientKey: "tui-1",
		...overrides,
	};
}

describe("TUI spawn options", () => {
	it("only splits explicit terminal IDs from a worker that cannot load extensions", () => {
		const config = { noExtensions: true };
		const plain = tuiSpec({ config });
		const a = { WT_SESSION: "first", TERM_SESSION_ID: "a", ITERM_SESSION_ID: "one", PATH: "/bin" };
		const b = { WT_SESSION: "second", PATH: "/bin" };
		const key = workerCompatibilityKey(plain, a);
		expect(splitWorkerEnvironment(config, a)).toEqual({
			base: { PATH: "/bin" },
			terminal: { WT_SESSION: "first", TERM_SESSION_ID: "a", ITERM_SESSION_ID: "one" },
		});
		expect(workerCompatibilityKey(plain, b)).toBe(key);
		expect(workerCompatibilityKey(plain, { ...b, VOLT_CODING_AGENT_DIR: "/overridden" })).toBe(key);
		for (const variable of ["PATH", "PWD", "SHLVL", "OPENAI_API_KEY", "CUSTOM", "wt_session"]) {
			expect(workerCompatibilityKey(plain, { ...b, [variable]: "different" })).not.toBe(key);
		}
		for (const options of [{}, { noExtensions: true, extensions: ["/ext"] }]) {
			const spec = tuiSpec({ config: options });
			expect(workerCompatibilityKey(spec, a)).not.toBe(workerCompatibilityKey(spec, b));
		}
		expect(splitWorkerEnvironment(config, { ...b, NODE_OPTIONS: "--require preload" }).terminal).toBeUndefined();
	});

	it("isolates terminal-sensitive configuration commands across asynchronous conversations", async () => {
		const previous = process.env.WT_SESSION;
		const run = (id: string) =>
			withConversationEnvironment(tuiSpec({ terminalEnv: { WT_SESSION: id } }), async () => {
				await Promise.resolve();
				expect(process.env.WT_SESSION).toBe(previous);
				expect(getShellEnv().WT_SESSION).toBe(id);
				const args = ["-p", "process.env.WT_SESSION ?? 'unset'"];
				expect(spawnProcessSync(process.execPath, args, { encoding: "utf8" }).stdout.trim()).toBe(id);
				expect(spawnProcessSync(process.execPath, args, { encoding: "utf8", env: {} }).stdout.trim()).toBe("unset");
				expect(resolveConfigValue("$WT_SESSION")).toBe(id);
				expect(resolveConfigValue('!printf "%s" "$WT_SESSION"')).toBe(id);
			});
		await Promise.all([run("first"), run("second")]);
		expect(getShellEnv().WT_SESSION).toBe(previous);
	});
	it("maps the CLI's arguments onto the closed schema, with local paths made absolute", () => {
		const args = parseArgs([
			"-e",
			"./ext.ts",
			"-e",
			"npm:@scope/pkg",
			"--tools",
			"read,bash",
			"--model",
			"sonnet:high",
			"--plan",
			"--models",
			"sonnet*",
			"--no-session",
			"--lsp",
			"--my-flag",
			"value",
			"--no-approve",
		]);
		const cwd = resolve("/work/project");
		const options = createWorkerSpawnOptions(args, {
			cwd,
			env: { PATH: "/bin", UNSET: undefined },
		});
		expect(options).toEqual({
			env: { PATH: "/bin" },
			config: {
				trust: false,
				extensions: [join(cwd, "ext.ts"), "npm:@scope/pkg"],
				tools: ["read", "bash"],
				lsp: true,
				flags: { "my-flag": "value" },
			},
			cwd,
			persist: false,
			session: { model: "sonnet:high", plan: true },
			modelScopePatterns: ["sonnet*"],
		});
		expect(checkWorkerSpawnOptions(options, { kind: "new" })).toBeUndefined();
	});

	it("refuses relative paths and a fork without a session file", () => {
		const options = createWorkerSpawnOptions(parseArgs([]), { cwd: "/work/project", env: {} });
		expect(checkWorkerSpawnOptions({ ...options, cwd: "project" }, { kind: "new" })).toBeDefined();
		expect(
			checkWorkerSpawnOptions({ ...options, config: { extensions: ["./ext.ts"] } }, { kind: "new" }),
		).toBeDefined();
		expect(
			checkWorkerSpawnOptions({ ...options, config: { themes: ["npm:@scope/theme"] } }, { kind: "new" }),
		).toBeUndefined();
		expect(
			checkWorkerSpawnOptions(options, { kind: "session", sessionId: "s-1", sessionDir: "sessions" }),
		).toBeDefined();
		expect(
			checkWorkerSpawnOptions({ ...options, persist: false }, { kind: "fork", source: { sessionId: "s-1" } }),
		).toBeDefined();
	});

	it("keys a worker by its opener's kind, environment, and spawn-only options, never by one conversation's", () => {
		const key = workerCompatibilityKey(tuiSpec(), { PATH: "/bin", HOME: "/home/user" });
		// Another conversation, directory, or session-level option of the same TUI shares the key.
		expect(
			workerCompatibilityKey(
				tuiSpec({
					session: { sessionId: "s-2", inMemory: true },
					cwd: "/work/volt/packages",
					sessionOptions: { model: "sonnet", plan: true },
					modelScopePatterns: ["sonnet*"],
				}),
				{ HOME: "/home/user", PATH: "/bin" },
			),
		).toBe(key);
		// Options left at their defaults are the same options; the daemon's credentials and a terminal's resume
		// token are never inputs.
		expect(
			workerCompatibilityKey(
				tuiSpec({ config: { tools: ["read"], extensions: ["/ext/a.ts"], noExtensions: false, flags: {} } }),
				{
					PATH: "/bin",
					HOME: "/home/user",
					VOLT_IROH_RELAY_AUTH_TOKEN: "secret",
					OSC7577_TOKEN: "terminal",
				},
			),
		).toBe(key);
		expect(workerCompatibilityKey(tuiSpec(), { PATH: "/usr/bin", HOME: "/home/user" })).not.toBe(key);
		expect(
			workerCompatibilityKey(tuiSpec({ config: { tools: ["read"], trust: true, extensions: ["/ext/a.ts"] } }), {
				PATH: "/bin",
				HOME: "/home/user",
			}),
		).not.toBe(key);
		const phone: WorkerSpawnSpec = {
			workerId: "w-2",
			origin: "phone",
			workspace: { name: "volt", path: "/work/volt", generation: 1 },
			session: REF,
			cwd: "/work/volt",
			root: "/work/volt",
			projectCwd: "/work/volt",
			toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false },
			projectTrusted: false,
		};
		expect(workerCompatibilityKey(phone, undefined)).not.toBe(key);
		expect(
			workerCompatibilityKey(
				{ ...phone, toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false } },
				undefined,
			),
		).toBe(workerCompatibilityKey(phone, undefined));
		// A worker that decides trust itself (no override) never shares with one of `--no-approve` or `--approve`,
		// nor those two with each other; the opener's client key (a conversation's) is no part of the key.
		const env = { PATH: "/bin", HOME: "/home/user" };
		const trustKeys = [undefined, false, true].map((trust) =>
			workerCompatibilityKey(
				tuiSpec({
					config: { tools: ["read"], extensions: ["/ext/a.ts"], ...(trust === undefined ? {} : { trust }) },
				}),
				env,
			),
		);
		expect(new Set(trustKeys).size).toBe(3);
		expect(workerCompatibilityKey(tuiSpec({ clientKey: "tui-2" }), env)).toBe(workerCompatibilityKey(tuiSpec(), env));
		expect(workerCompatibilityKey({ ...phone, projectTrusted: true }, undefined)).not.toBe(
			workerCompatibilityKey(phone, undefined),
		);
	});

	it("keys a phone's worker by the tool names its policy denies, in any order", () => {
		const keyDenying = (denyTools?: string[]) => {
			const compatibility: WorkerCompatibility = {
				origin: "phone",
				toolPolicy: {
					tools: ["read"],
					allowUnlistedExtensionTools: true,
					...(denyTools === undefined ? {} : { denyTools }),
				},
				projectTrusted: true,
			};
			return workerCompatibilityKey(compatibility, undefined);
		};
		const key = keyDenying(["deploy", "publish"]);
		expect(keyDenying(["publish", "deploy"])).toBe(key);
		expect(keyDenying(["deploy"])).not.toBe(key);
		expect(keyDenying()).not.toBe(key);
		expect(keyDenying([])).toBe(keyDenying());
	});

	it("names the spawn-only options a live worker does not share", () => {
		expect(
			differingSpawnOnlyOptions({ tools: ["read"], extensions: ["/ext/a.ts"], noThemes: false }, tuiSpec()),
		).toEqual([]);
		expect(differingSpawnOnlyOptions({ tools: ["bash"], trust: true }, tuiSpec())).toEqual([
			"trust",
			"extensions",
			"tools",
		]);
		expect(normalizeWorkerAgentConfig({ lsp: false, flags: {}, profile: "work" })).toEqual({ profile: "work" });
		// `--no-approve` is an override, not a default: the worker keeps it, and a live trusted worker names it.
		expect(normalizeWorkerAgentConfig({ trust: false, lsp: false })).toEqual({ trust: false });
		expect(differingSpawnOnlyOptions({ trust: false }, tuiSpec({ config: { trust: true } }))).toEqual(["trust"]);
		expect(differingSpawnOnlyOptions({}, tuiSpec({ config: { trust: false } }))).toEqual(["trust"]);
	});

	it("runs a worker with its opener's environment less the daemon's credentials and a terminal's resume token, in the daemon's agent directory", () => {
		expect(
			workerEnvironment("/agent", {
				PATH: "/bin",
				VOLT_CODING_AGENT_DIR: "/elsewhere",
				VOLT_IROH_RELAY_AUTH_TOKEN: "relay",
				VOLT_PUSH_RELAY_AUTH_TOKEN: "push",
				OSC7577_TOKEN: "terminal",
			}),
		).toEqual({ PATH: "/bin", VOLT_CODING_AGENT_DIR: "/agent" });
	});

	it("reads a conversation's trust as decided for its project only; elsewhere the saved decision", () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-worker-trust-")));
		cleanups.push(() => rmSync(root, { recursive: true, force: true }));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		const opened = projectNeedingTrust(root, "opened");
		const elsewhere = projectNeedingTrust(root, "elsewhere");
		const saved = projectNeedingTrust(root, "saved");
		const plain = join(root, "plain");
		mkdirSync(plain);
		new ProjectTrustStore(agentDir).set(saved, true);
		const decided = new Map([[projectTrustPath(agentDir, opened) ?? "", true]]);
		expect(resolveConversationProjectTrust(agentDir, opened, decided)).toBe(true);
		expect(resolveConversationProjectTrust(agentDir, elsewhere, decided)).toBe(false);
		expect(resolveConversationProjectTrust(agentDir, saved, decided)).toBe(true);
		// Nothing there needs trust; a later `.volt` does.
		expect(resolveConversationProjectTrust(agentDir, plain, new Map())).toBe(true);
		projectNeedingTrust(root, "plain");
		expect(resolveConversationProjectTrust(agentDir, plain, new Map())).toBe(false);
		// A refusal holds even where nothing needs trust, and over a saved trust.
		expect(
			resolveConversationProjectTrust(agentDir, plain, new Map([[projectTrustPath(agentDir, plain) ?? "", false]])),
		).toBe(false);
		expect(
			resolveConversationProjectTrust(agentDir, saved, new Map([[projectTrustPath(agentDir, saved) ?? "", false]])),
		).toBe(false);
	});

	it("finds the directories never registered without asking: a root, a home, the agent directory's ancestors and insides", () => {
		const context = { homes: ["/home/user"], agentDirs: ["/home/user/.volt/agent"], caseInsensitive: false };
		expect(sensitiveDirectoryReason("/", context)).toBe("root");
		expect(sensitiveDirectoryReason("/home/user", context)).toBe("contains_agent_dir");
		expect(sensitiveDirectoryReason("/home/user/.volt", context)).toBe("contains_agent_dir");
		expect(sensitiveDirectoryReason("/home/user/.volt/agent", context)).toBe("contains_agent_dir");
		expect(sensitiveDirectoryReason("/home/user/.volt/agent/daemon", context)).toBe("inside_agent_dir");
		// With the agent directory elsewhere, the home directory and those containing it are still sensitive.
		const elsewhere = { ...context, agentDirs: ["/opt/volt/agent"] };
		expect(sensitiveDirectoryReason("/home/user", elsewhere)).toBe("home");
		expect(sensitiveDirectoryReason("/home/user/", elsewhere)).toBe("home");
		expect(sensitiveDirectoryReason("/home", elsewhere)).toBe("home");
		expect(sensitiveDirectoryReason("/opt", elsewhere)).toBe("contains_agent_dir");
		// A project under the home directory is not sensitive.
		expect(sensitiveDirectoryReason("/home/user/projects/app", context)).toBeUndefined();
		expect(sensitiveDirectoryReason("/srv/work", context)).toBeUndefined();
		// Case decides only where the filesystems ignore it (Windows path comparison always ignores it).
		if (process.platform !== "win32") expect(sensitiveDirectoryReason("/Home/User", elsewhere)).toBeUndefined();
		expect(sensitiveDirectoryReason("/Home/User", { ...elsewhere, caseInsensitive: true })).toBe("home");
		expect(sensitiveDirectoryReason("/HOME/USER/.VOLT", { ...context, caseInsensitive: true })).toBe(
			"contains_agent_dir",
		);
	});
});
