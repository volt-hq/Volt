import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as commands from "../src/core/exec.ts";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import { closeExtensionGroup } from "../src/core/extensions/thread-host.ts";
import { inspectThreadSource } from "../src/core/extensions/thread-source.ts";
import type { ExtensionCommandContext } from "../src/core/extensions/types.ts";
import { projectTrustPath } from "../src/core/project-trust.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import type { WorkerSpawnSpec } from "../src/daemon/control-protocol.ts";
import { establishedProjectTrust } from "../src/daemon/worker/host.ts";
import { terminalEnvironment } from "../src/utils/conversation-environment.ts";

let root: string;
const owners = [{ WT_SESSION: "left" }, { WT_SESSION: "right" }];
const extensions = fileURLToPath(new URL("../../../.volt/extensions/", import.meta.url));
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-project-extensions-"));
});
afterEach(() => {
	for (const owner of owners) closeExtensionGroup(owner);
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

it("honors opener decisions and inherited trust without skipping user hooks", () => {
	const cwd = join(root, "repo");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".volt", "extensions"), { recursive: true });
	const spec = { origin: "tui", config: {}, cwd } as Extract<WorkerSpawnSpec, { origin: "tui" }>;
	const trust = new ProjectTrustStore(agentDir);
	const path = projectTrustPath(agentDir, cwd)!;
	expect(establishedProjectTrust(spec, agentDir, undefined)).toBeUndefined();
	trust.set(root, true);
	expect(establishedProjectTrust(spec, agentDir, undefined)).toBe(true);
	trust.set(cwd, false);
	expect(establishedProjectTrust(spec, agentDir, undefined)).toBe(false);
	mkdirSync(join(agentDir, "extensions"));
	writeFileSync(join(agentDir, "extensions", "trust.ts"), "throw Error('Do not evaluate')");
	expect(establishedProjectTrust(spec, agentDir, undefined)).toBeUndefined();
	expect(establishedProjectTrust(spec, agentDir, new Map([[path, true]]))).toBe(true);
	const preflight = { ...spec, projectTrust: { path, trusted: true } };
	expect(establishedProjectTrust(preflight, agentDir, undefined)).toBe(true);
	expect(establishedProjectTrust({ ...preflight, config: { trust: false } }, agentDir, undefined)).toBe(false);
	expect(
		establishedProjectTrust({ ...spec, projectTrust: { path: root, trusted: true } }, agentDir, undefined),
	).toBeUndefined();
});

it("pins every deferred dependency and declines unknown or escaping imports", async () => {
	cpSync(join(extensions, "swarm-review"), root, { recursive: true });
	const entry = join(root, "index.ts");
	const file = join(root, "prompts.ts");
	const original = readFileSync(file, "utf8");
	const admitted = await inspectThreadSource(entry, false);
	expect(admitted?.modules?.has("./prompts.ts")).toBe(true);
	const { declarations, errors } = await loadExtensions([{ path: entry, owner: owners[0] }], root);
	expect(errors).toEqual([]);
	writeFileSync(file, `${original}\n// modified`);
	await expect(declarations![0].load()).rejects.toThrow(/changed before activation/);
	for (const source of ["../outside.ts", "unrecognized-module"]) {
		writeFileSync(file, `import {x} from "${source}";\n${original}`);
		await expect(inspectThreadSource(entry, false)).rejects.toThrow(/Unsupported review module/);
	}
});

it("restores deep history, isolates late metadata and respects manual names and retirement", async () => {
	const pending = new Map<string, (title: string) => void>();
	vi.spyOn(commands, "execCommand").mockImplementation(async (command, args) => {
		if (command !== "gh") throw new Error("Unexpected command");
		const key = `${terminalEnvironment()?.WT_SESSION}:${args[2]}`;
		const title = await new Promise<string>((resolve) => pending.set(key, resolve));
		return { code: 0, killed: false, stdout: JSON.stringify({ title }), stderr: "" };
	});
	const prompt = (id: number) => `You are given one or more GitHub PR URLs: pr-${id}`;
	const [a, b] = await Promise.all(
		owners.map(async (owner) => {
			const {
				errors,
				extensions: loaded,
				runtime,
			} = await loadExtensions([{ path: join(extensions, "prompt-url-widget.ts"), owner }], root);
			expect(errors).toEqual([]);
			const setPanel = vi.fn();
			let name: string | undefined;
			runtime.getSessionName = () => name;
			runtime.setSessionName = async (value) => {
				name = value;
			};
			const ctx = {
				cwd: root,
				hasUI: true,
				mode: "interactive",
				signal: new AbortController().signal,
				ui: { setPanel },
				sessionManager: {
					getEntries: () => [
						{
							type: "message",
							message: { role: "user", content: [{ type: "image" }, { type: "text", text: prompt(1) }] },
						},
						...Array.from({ length: 130 }, () => ({
							type: "message",
							message: { role: "user", content: "unrelated" },
						})),
						{ type: "message", message: { role: "user", content: "x".repeat(180000) } },
						{ type: "message", message: { role: "assistant", content: prompt(3) } },
					],
				},
			} as unknown as ExtensionCommandContext;
			const handlers = loaded[0].handlers;
			await handlers.get("session_start")![0]({ type: "session_start", reason: "resume" }, ctx);
			expect(name).toBe("PR: pr-1");
			return {
				runtime,
				setPanel,
				getName: () => name,
				show: (id: number) =>
					handlers.get("before_agent_start")![0]({ type: "before_agent_start", prompt: prompt(id) }, ctx),
			};
		}),
	);
	await vi.waitFor(() => expect(pending.size).toBe(2));
	await a.show(2);
	await vi.waitFor(() => expect(pending.has("left:pr-2")).toBe(true));
	await a.runtime.setSessionName("manual");
	pending.get("left:pr-2")!("newest");
	pending.get("right:pr-1")!("right title");
	await vi.waitFor(() => {
		expect(a.setPanel).toHaveBeenCalledTimes(3);
		expect(b.getName()).toBe("PR: right title (pr-1)");
	});
	pending.get("left:pr-1")!("stale");
	await b.show(4);
	await vi.waitFor(() => expect(pending.has("right:pr-4")).toBe(true));
	b.runtime.invalidate("retired");
	pending.get("right:pr-4")!("late");
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(a.getName()).toBe("manual");
	expect(a.setPanel).toHaveBeenCalledTimes(3);
	expect(a.setPanel.mock.lastCall?.[1].node.title[0].text).toBe("newest");
	expect(b.setPanel).toHaveBeenCalledTimes(3);
});
