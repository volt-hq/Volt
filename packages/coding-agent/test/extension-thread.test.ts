import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import { closeExtensionGroup, processRequired } from "../src/core/extensions/thread-host.ts";
import type { Extension, ExtensionCommandContext } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import type { WorkerSpawnSpec } from "../src/daemon/control-protocol.ts";
import { splitWorkerEnvironment, workerCompatibilityKey } from "../src/daemon/worker-spawn-options.ts";
import { withConversationEnvironment } from "../src/utils/conversation-environment.ts";
import { extensionPlacement } from "../src/utils/extension-placement.ts";

const a = { WT_SESSION: "terminal-a", TERM_SESSION_ID: "term-a", ITERM_SESSION_ID: "iterm-a" };
const b = { WT_SESSION: "terminal-b", TERM_SESSION_ID: "term-b", ITERM_SESSION_ID: "iterm-b" };
const original = process.env.WT_SESSION;
let root: string;
let path: string;
function install(permissions: string[] = ["exec"], optIn = true) {
	writeFileSync(
		join(path, "package.json"),
		JSON.stringify({
			name: "fixture",
			version: "1.0.0",
			...(optIn && { voltExtensionHost: "worker-thread" }),
			volt: { id: "fixture", displayName: "Fixture", entry: "index.js", permissions },
		}),
	);
}
function context(signal = new AbortController().signal) {
	return {
		cwd: root,
		hasUI: true,
		mode: "rpc",
		invokedBy: "local",
		ui: { notify: vi.fn() },
		signal,
	} as unknown as ExtensionCommandContext;
}
function run(extension: Extension, ctx: ExtensionCommandContext, args = "") {
	const command = extension.commands.get("check");
	if (!command) throw new Error("Missing command");
	return command.handler(args, ctx);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-extension-thread-"));
	path = join(root, "extensions", "fixture");
	mkdirSync(path, { recursive: true });
	install();
	writeFileSync(
		join(path, "index.js"),
		`
const ids=()=>[process.env.WT_SESSION,process.env.TERM_SESSION_ID,process.env.ITERM_SESSION_ID].join();
const atImport=ids();
globalThis.loaded=(globalThis.loaded||0)+1;
module.exports = volt=>{
	const factory=ids();
	volt.on("session_start",async (event,ctx)=>ctx.ui.notify(ids()));
	volt.registerCommand("check",{handler:async (args,ctx)=>{
		if (args==="exit") process.exit(1);
		if (args==="pending") await new Promise(resolve=>ctx.signal.addEventListener("abort",resolve));
		if (args==="pending") return;
		const timer=await new Promise(resolve=>setTimeout(()=>resolve(ids()),5));
		const script="process.stdout.write(("+ids.toString()+")())";
		const direct=require("node:child_process").execFileSync(process.execPath,["-e",script],{encoding:"utf8",windowsHide:true});
		const result=await volt.exec(process.execPath,["-e",script]);
		ctx.ui.notify(JSON.stringify([atImport,factory,timer,direct,result.stdout,globalThis.loaded,ctx.invokedBy]));
	}});
	volt.registerTool({name:"probe",label:"Probe",description:"probe",parameters:{type:"object",properties:{}},
		execute:async(id,params,signal,progress,ctx)=>{
			const result={content:[{type:"text",text:ids()}],details:{cwd:ctx.cwd}};
			progress(result);
			return result;
		}});
};`,
	);
});
afterEach(() => {
	closeExtensionGroup(a);
	closeExtensionGroup(b);
	rmSync(root, { recursive: true, force: true });
});

describe("isolated extension hosts", () => {
	it("binds imports, factories, timers, direct children and Volt calls to the opener", async () => {
		const [first, second] = await Promise.all([a, b].map((owner) => loadExtensions([{ path, owner }], root)));
		expect([first.errors, second.errors]).toEqual([[], []]);
		const left = context(),
			right = context();
		await Promise.all([
			withConversationEnvironment({ origin: "tui", terminalEnv: b } as WorkerSpawnSpec, () =>
				run(first.extensions[0], left),
			),
			run(second.extensions[0], right),
		]);
		for (const [ctx, owner] of [
			[left, a],
			[right, b],
		] as const) {
			const ids = Object.values(owner).join();
			expect(ctx.ui.notify).toHaveBeenCalledWith(JSON.stringify([ids, ids, ids, ids, ids, 1, "local"]));
		}
		expect(process.env.WT_SESSION).toBe(original);
		const progress = vi.fn();
		const ext = first.extensions[0];
		const result = await ext.tools.get("probe")?.definition.execute("id", {}, left.signal, progress, left);
		expect(result?.content).toEqual([{ type: "text", text: Object.values(a).join() }]);
		expect(progress).toHaveBeenCalledWith(result);
		await ext.handlers.get("session_start")?.[0]({ type: "session_start", reason: "startup" }, left);
		expect(left.ui.notify).toHaveBeenCalledWith(Object.values(a).join());
	});
	it("rejects cancelled and retired calls and contains an exiting worker", async () => {
		const one = await loadExtensions([{ path, owner: a }], root);
		const two = await loadExtensions([{ path, owner: b }], root);
		const controller = new AbortController();
		const pending = run(one.extensions[0], context(controller.signal), "pending");
		controller.abort(new Error("cancelled"));
		await expect(pending).rejects.toThrow("cancelled");
		await expect(run(one.extensions[0], context(), "exit")).rejects.toThrow("stopped");
		await run(two.extensions[0], context());
		two.runtime.invalidate("stale");
		await expect(run(two.extensions[0], context())).rejects.toThrow("stale");
	});
	it("enforces permissions on the host and rejects oversized requests", async () => {
		install([]);
		const loaded = await loadExtensions([{ path, owner: a }], root);
		await expect(run(loaded.extensions[0], context())).rejects.toThrow(/exec/);
		await expect(run(loaded.extensions[0], context(), "x".repeat(5 * 1024 * 1024))).rejects.toThrow(/4 MiB/);
	});
	it("detects incompatible installs before evaluating any module or retiring the running generation", async () => {
		const owner = { ...a };
		const loader = withConversationEnvironment(
			{ origin: "tui", terminalEnv: owner } as WorkerSpawnSpec,
			() => new DefaultResourceLoader({ agentDir: root, cwd: root }),
		);
		await loader.reload();
		const current = loader.getExtensions();
		try {
			expect(current.errors).toEqual([]);
			expect(extensionPlacement(root)).toBe("thread");
			writeFileSync(
				join(root, "extensions", "other.js"),
				'require("node:fs").writeFileSync(__dirname+"/evaluated","bad")',
			);
			expect(extensionPlacement(root)).toBe("process");
			await expect(loader.checkExtensionPlacement()).rejects.toThrow(/pending/);
			await expect(loader.rescanExtensions([])).rejects.toThrow(/pending/);
			expect(existsSync(join(root, "extensions", "evaluated"))).toBe(false);
			expect(processRequired.has(owner)).toBe(true);
			await run(current.extensions[0], context());
		} finally {
			closeExtensionGroup(owner);
		}
	});
	it("checks disabled packages again on activation, without executing a changed entry", async () => {
		const owner = { ...a };
		writeFileSync(join(root, "settings.json"), JSON.stringify({ extensions: { fixture: { enabled: false } } }));
		const loader = withConversationEnvironment(
			{ origin: "tui", terminalEnv: owner } as WorkerSpawnSpec,
			() => new DefaultResourceLoader({ agentDir: root, cwd: root }),
		);
		writeFileSync(
			join(path, "index.js"),
			'require("node:fs").writeFileSync(__dirname+"/evaluated","bad");module.exports=()=>{}',
		);
		try {
			await loader.reload();
			const current = loader.getExtensions();
			expect(current.extensions).toHaveLength(0);
			expect(extensionPlacement(root)).toBe("thread");
			const declaration = current.declarations?.[0];
			if (!declaration) throw new Error("Missing declaration");
			install([], false);
			await expect(declaration.load()).rejects.toThrow(/pending/);
			expect(existsSync(join(path, "evaluated"))).toBe(false);
			expect(processRequired.has(owner)).toBe(true);
		} finally {
			closeExtensionGroup(owner);
		}
	});

	it("shares one thread inside a group with independent instances and retirement", async () => {
		writeFileSync(
			join(path, "index.js"),
			`
			const {threadId}=require("node:worker_threads");
			module.exports=volt=>{
				let count=0;
				volt.registerCommand("check",{handler:async(_,ctx)=>ctx.ui.notify(threadId+"-"+(++count))});
			};
		`,
		);
		const [parent, child] = await Promise.all([1, 2].map(() => loadExtensions([{ path, owner: a }], root)));
		const one = context(),
			two = context();
		await run(parent.extensions[0], one);
		await run(child.extensions[0], two);
		const id = vi.mocked(one.ui.notify).mock.calls[0]?.[0];
		expect(id).toMatch(/^\d+-1$/);
		expect(two.ui.notify).toHaveBeenCalledWith(id);
		parent.runtime.invalidate("stale");
		await run(child.extensions[0], two);
		expect(two.ui.notify).toHaveBeenLastCalledWith(String(id).replace(/-1$/, "-2"));
	});

	it("never opts an ordinary package or an ambiguous profile into sharing", () => {
		expect(extensionPlacement(root)).toBe("thread");
		install([], false);
		expect(extensionPlacement(root)).toBe("process");
		install();
		writeFileSync(join(root, "settings.json"), JSON.stringify({ profiles: { other: { packages: ["missing"] } } }));
		expect(extensionPlacement(root)).toBe("process");
		expect(extensionPlacement(join(root, "absent"))).toBe("empty");
	});
	it("separates placement modes even with no ID and compares everything else", () => {
		const shared = { origin: "tui" as const, config: {}, terminalEnv: {} };
		expect(workerCompatibilityKey(shared, a)).toBe(workerCompatibilityKey(shared, b));
		expect(workerCompatibilityKey(shared, {})).not.toBe(workerCompatibilityKey({ origin: "tui", config: {} }, {}));
		const differences: Record<string, string>[] = [
			{ PATH: "other" },
			{ API_KEY: "other" },
			{ NODE_OPTIONS: "--inspect" },
		];
		for (const change of differences) {
			expect(workerCompatibilityKey(shared, { ...a, ...change })).not.toBe(workerCompatibilityKey(shared, b));
		}
		const invalid: Record<string, string>[] = [
			{ NODE_OPTIONS: "" },
			{ wt_session: "alias" },
			{ WT_SESSION: "invalid\n" },
		];
		for (const change of invalid) {
			expect(splitWorkerEnvironment({}, { ...a, ...change }, true).terminal).toBeUndefined();
		}
		expect(splitWorkerEnvironment({ extensions: ["file.ts"] }, a, true).terminal).toBeUndefined();
	});
});
