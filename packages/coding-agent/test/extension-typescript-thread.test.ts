import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import { closeExtensionGroup, processRequired } from "../src/core/extensions/thread-host.ts";
import { inspectThreadSource } from "../src/core/extensions/thread-source.ts";
import type { Extension, ExtensionCommandContext } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import type { WorkerSpawnSpec } from "../src/daemon/control-protocol.ts";
import { withConversationEnvironment } from "../src/utils/conversation-environment.ts";
import { extensionPlacement } from "../src/utils/extension-placement.ts";

let root: string;
let dir: string;
let entry: string;
let owner: { WT_SESSION: string };
const other = { WT_SESSION: "other" };
const header = `import {defineManifest,type ExtensionAPI} from "@hansjm10/volt-coding-agent";
export const manifest=defineManifest({id:"demo",displayName:"Demo",permissions:["exec"]});`;
function example(name: string) {
	copyFileSync(new URL(`../examples/extensions/${name}.ts`, import.meta.url), join(dir, name + ".ts"));
}
function loader() {
	return withConversationEnvironment(
		{ origin: "tui", terminalEnv: owner } as WorkerSpawnSpec,
		() => new DefaultResourceLoader({ agentDir: root, cwd: root }),
	);
}
function context() {
	return {
		cwd: root,
		mode: "rpc",
		hasUI: true,
		ui: { notify: vi.fn(), setPanel: vi.fn(), setStatus: vi.fn(), setTitle: vi.fn() },
		signal: new AbortController().signal,
	} as unknown as ExtensionCommandContext;
}
async function invoke(ext: Extension, ctx: ExtensionCommandContext, args = "") {
	const cmd = ext.commands.get("check");
	if (!cmd) throw new Error("Missing test command");
	await cmd.handler(args, ctx);
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-ts-thread-"));
	dir = join(root, "extensions");
	mkdirSync(dir);
	entry = join(dir, "demo.ts");
	owner = { WT_SESSION: "original" };
});
afterEach(() => {
	closeExtensionGroup(owner);
	closeExtensionGroup(other);
	rmSync(root, { recursive: true, force: true });
});

describe("automatic TypeScript extension isolation", () => {
	it("loads unchanged examples, TypeBox tools and UI operations through discovery", async () => {
		for (const name of [
			"input-transform",
			"input-transform-streaming",
			"prompt-customizer",
			"hello",
			"inline-bash",
			"claude-rules",
			"widget-placement",
			"status-line",
			"model-status",
		])
			example(name);
		expect(extensionPlacement(root)).toBe("thread");
		const resources = loader();
		await resources.checkExtensionPlacement();
		await resources.reload();
		const { errors, extensions } = resources.getExtensions();
		expect(errors).toEqual([]);
		expect(extensions).toHaveLength(9);
		const ctx = context();
		for (const ext of extensions)
			for (const cb of ext.handlers.get("session_start") ?? []) await cb({ type: "session_start" }, ctx);
		expect(ctx.ui.setPanel).toHaveBeenCalledTimes(3);
		expect(ctx.ui.setStatus).toHaveBeenCalledTimes(1);
		const hello = extensions.find((ext) => ext.id === "hello")?.tools.get("hello")?.definition;
		expect(hello?.parameters).toMatchObject({ properties: { name: { type: "string" } } });
		expect((await hello?.execute("id", { name: "Volt" }, ctx.signal, undefined, ctx))?.details).toEqual({
			greeted: "Volt",
		});
		const input = extensions.find((ext) => ext.id === "input-transform")?.handlers.get("input")?.[0];
		expect(await input?.({ type: "input", text: "ping", source: "interactive" }, ctx)).toEqual({ action: "handled" });
		expect(ctx.ui.notify).toHaveBeenCalledWith("pong", "info");
	});
	it("shares immutable code only, binds direct and host subprocesses to the opener and isolates module state", async () => {
		writeFileSync(
			entry,
			`${header}
import {execFileSync} from "node:child_process";
const atImport:string=process.env.WT_SESSION;
let count=0;
export default function start(api:ExtensionAPI){
 const factory=process.env.WT_SESSION;
 api.registerCommand("check",{async handler(args,ctx){
  await new Promise(resolve=>setTimeout(resolve,1));
  const argv=["-p","process.env.WT_SESSION"];
  const direct=execFileSync(process.execPath,argv,{encoding:"utf8",windowsHide:true}).trim();
  const result=await api.exec(process.execPath,argv);
  ctx.ui.notify([atImport,factory,direct,result.stdout.trim(),++count].join(","));
 }});
}`,
		);
		const [a, b] = await Promise.all([inspectThreadSource(entry, false), inspectThreadSource(entry, false)]);
		expect(a?.compiled).toBeDefined();
		expect(a?.compiled).toBe(b?.compiled);
		const results = await Promise.all(
			[owner, other, owner].map((terminal) => loadExtensions([{ path: entry, owner: terminal }], root)),
		);
		const views = results.map(() => context());
		await withConversationEnvironment({ origin: "tui", terminalEnv: other } as WorkerSpawnSpec, () =>
			Promise.all(results.map((r, i) => invoke(r.extensions[0], views[i]))),
		);
		for (const [i, id] of ["original", "other", "original"].entries())
			expect(views[i].ui.notify).toHaveBeenCalledWith([id, id, id, id, 1].join(","));
		results[0].runtime.invalidate("stale");
		await expect(invoke(results[0].extensions[0], views[0])).rejects.toThrow("stale");
		await invoke(results[2].extensions[0], views[2]);
		expect(views[2].ui.notify).toHaveBeenLastCalledWith("original,original,original,original,2");
	});
	it("preserves large data and still enforces host permissions", async () => {
		writeFileSync(
			entry,
			`${header.replace('["exec"]', "[]")}
export default function(api){api.registerCommand("check",{async handler(text,ctx){
 if(text)ctx.ui.notify(text);
 else await api.exec("unreachable",[]);
}})}`,
		);
		const result = await loadExtensions([{ path: entry, owner }], root);
		expect(result.errors).toEqual([]);
		const ctx = context();
		const text = "a".repeat(5 * 1024 * 1024);
		await invoke(result.extensions[0], ctx, text);
		expect(ctx.ui.notify).toHaveBeenCalledWith(text);
		await expect(invoke(result.extensions[0], ctx)).rejects.toThrow(/exec/);
	});
	it("keeps a single file's evaluated module across enables, then refuses a changed snapshot", async () => {
		const marker = join(root, "evaluated");
		writeFileSync(join(root, "settings.json"), JSON.stringify({ extensions: { demo: { enabled: false } } }));
		const code = `${header}
import {appendFileSync} from "node:fs";
const once=appendFileSync(${JSON.stringify(marker)},"import;");
export default function(){appendFileSync(${JSON.stringify(marker)},"factory;")}`;
		writeFileSync(entry, code);
		const resources = loader();
		await resources.checkExtensionPlacement();
		expect(existsSync(marker)).toBe(false);
		await resources.reload();
		expect(readFileSync(marker, "utf8")).toBe("import;");
		const declaration = resources.getExtensions().declarations?.[0];
		if (!declaration) throw new Error("Missing declaration");
		(await declaration.load()).lifetime.retire("disabled");
		await declaration.load();
		expect(readFileSync(marker, "utf8")).toBe("import;factory;factory;");
		writeFileSync(entry, code + "\n// changed");
		await expect(declaration.load()).rejects.toThrow(/changed before activation/);
		expect(readFileSync(marker, "utf8")).toBe("import;factory;factory;");
	});
	it("evaluates duplicate files once in order, runs only the winning factory and rejects stale reloads", async () => {
		const marker = join(root, "evaluations");
		const pkg = join(dir, "local");
		mkdirSync(pkg);
		const index = join(pkg, "index.ts");
		const file = (name: string) => `${header}
import {appendFileSync} from "node:fs";
const once=appendFileSync(${JSON.stringify(marker)},"${name};");
export default function(volt:ExtensionAPI){
 appendFileSync(${JSON.stringify(marker)},"${name}-factory;");
 volt.on("session_start",(_event,ctx)=>ctx.ui.setTitle("${name}"));
}`;
		writeFileSync(entry, file("project"));
		writeFileSync(index, file("user"));
		expect(extensionPlacement(root)).toBe("thread");
		const result = await loadExtensions(
			[
				{ path: entry, scope: "project", owner },
				{ path: index, scope: "user", owner },
			],
			root,
		);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].error).toMatch(/already used/);
		expect(readFileSync(marker, "utf8")).toBe("project;user;user-factory;");
		const ctx = context();
		await result.extensions[0].handlers.get("session_start")?.[0]({}, ctx);
		expect(ctx.ui.setTitle).toHaveBeenCalledWith("user");
		result.runtime.invalidate("stale");
		await expect(result.declarations?.[0].load()).rejects.toThrow(/stale/);
		expect(readFileSync(marker, "utf8")).toBe("project;user;user-factory;");
	});
	it("distinguishes changed source, unresolved dependencies and import failures", async () => {
		writeFileSync(
			entry,
			`${header}
import {helper} from "./helper.ts";
export default function(volt:ExtensionAPI){volt.on("input",async()=>helper())}`,
		);
		expect(await inspectThreadSource(entry, false)).toBeUndefined();
		writeFileSync(
			entry,
			`${header}
export default function(volt:ExtensionAPI){volt.on("input",async()=>({action:"continue"}))}`,
		);
		expect((await inspectThreadSource(entry, false))?.compiled).toBeDefined();
		writeFileSync(
			entry,
			`${header}
export default function(volt:ExtensionAPI){ throw new Error("user code failure"); }`,
		);
		const result = await loadExtensions([{ path: entry, owner }], root);
		expect(result.errors[0].error).toContain("user code failure");
		expect(processRequired.has(owner)).toBe(false);
		writeFileSync(entry, "export default function(");
		expect(await inspectThreadSource(entry, false)).toBeUndefined();
	});
	it("keeps local package metadata authoritative and skips disabled factories", async () => {
		const sub = join(dir, "pkg");
		mkdirSync(sub);
		const marker = join(root, "evaluated");
		writeFileSync(
			join(sub, "package.json"),
			JSON.stringify({ volt: { id: "demo", displayName: "Demo", entry: "index.ts" } }),
		);
		writeFileSync(join(root, "settings.json"), JSON.stringify({ extensions: { demo: { enabled: false } } }));
		writeFileSync(
			join(sub, "index.ts"),
			`import {writeFileSync} from "node:fs";
const once=writeFileSync(${JSON.stringify(marker)},"import");
export default function(volt){volt.on("input",async()=>({action:"continue"}))}`,
		);
		expect(extensionPlacement(root)).toBe("thread");
		const resources = loader();
		await resources.reload();
		const result = resources.getExtensions();
		expect(result.errors).toEqual([]);
		expect(result.extensions).toHaveLength(0);
		expect(existsSync(marker)).toBe(false);
		await result.declarations?.[0].load();
		expect(existsSync(marker)).toBe(true);
		expect(await inspectThreadSource(sub, true)).toBeUndefined();
	});
	it("declines unsupported callbacks, imports and aliases without executing the source", async () => {
		const marker = join(root, "evaluated");
		for (const statement of [
			'volt.on("tool_call", async()=>{})',
			'volt.on("input",(_,c)=>c.sessionManager.getEntries())',
			'volt.on("input",(_,c)=>setTimeout(()=>c.ui.notify("late"),10))',
			'volt.on("input",(_,c)=>{const alias=c; return alias.ui.confirm("unsafe")})',
			'const off=volt.on("input",async()=>{})',
			'const x=volt; x.registerProvider("provider",{})',
			'volt["on"]("input",()=>{})',
			'volt.registerCommand("bad",{handler(){},getArgumentCompletions(){}})',
			'volt.on("input",async()=>import("./helper.ts"))',
			'process.chdir("/")',
			'const x=require("./extra")',
		]) {
			writeFileSync(
				entry,
				`${header}
import {writeFileSync} from "node:fs";
const stamp=writeFileSync(${JSON.stringify(marker)},"bad");
export default function(volt){${statement}}`,
			);
			expect(await inspectThreadSource(entry, false), statement).toBeUndefined();
		}
		await expect(loader().checkExtensionPlacement()).rejects.toThrow(/pending/);
		expect(processRequired.has(owner)).toBe(true);
		expect(existsSync(marker)).toBe(false);
	});
	it("does not compile or evaluate a project file before trust and never reruns a user factory in the trust pass", async () => {
		const marker = join(root, "activated");
		const project = join(root, ".volt", "extensions");
		mkdirSync(project, { recursive: true });
		const code = (id: string) => `import {appendFileSync} from "node:fs";
export const manifest={id:"${id}",displayName:"Example"};
const once=appendFileSync(${JSON.stringify(marker)},"${id};");
export default function(){appendFileSync(${JSON.stringify(marker)},"${id}-factory;")}`;
		writeFileSync(entry, code("user"));
		writeFileSync(join(project, "local.ts"), code("project"));
		const resources = loader();
		await resources.reload({
			resolveProjectTrust: async () => {
				expect(readFileSync(marker, "utf8")).toBe("user;user-factory;");
				return true;
			},
		});
		expect(resources.getExtensions().errors).toEqual([]);
		expect(readFileSync(marker, "utf8")).toBe("user;user-factory;project;project-factory;");
	});
	it("uses the captured environment across all terminal IDs and an opener without IDs", async () => {
		const all = { WT_SESSION: "win", TERM_SESSION_ID: "term", ITERM_SESSION_ID: "iterm" };
		const missing = {};
		const prior = [process.env.WT_SESSION, process.env.TERM_SESSION_ID, process.env.ITERM_SESSION_ID];
		writeFileSync(
			entry,
			`${header}
const ids=()=>[process.env.WT_SESSION,process.env.TERM_SESSION_ID,process.env.ITERM_SESSION_ID].join(",");
export default function(volt){volt.registerCommand("check",{async handler(_,ctx){ctx.ui.notify(ids())}})}`,
		);
		try {
			for (const [terminal, expected] of [
				[all, "win,term,iterm"],
				[missing, prior.join(",")],
			] as const) {
				const result = await loadExtensions([{ path: entry, owner: terminal }], root);
				expect(result.errors).toEqual([]);
				const ctx = context();
				await invoke(result.extensions[0], ctx);
				expect(ctx.ui.notify).toHaveBeenCalledWith(expected);
			}
		} finally {
			closeExtensionGroup(all);
			closeExtensionGroup(missing);
		}
	});
	it("stages incompatibilities before rescan and leaves the current generation callable", async () => {
		example("input-transform");
		const resources = loader();
		await resources.reload();
		const input = resources.getExtensions().extensions[0].handlers.get("input")?.[0];
		for (const name of ["dynamic-tools", "structured-output", "session-name"]) {
			example(name);
			expect(await inspectThreadSource(join(dir, name + ".ts"), false)).toBeUndefined();
		}
		await expect(resources.rescanExtensions([])).rejects.toThrow(/pending/);
		expect(await input?.({ text: "ping" }, context())).toEqual({ action: "handled" });
	});
});
