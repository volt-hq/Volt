import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { isBundledCli, isStandaloneBinary } from "../../config.ts";
import { type PackageExtension, readPackageManifest } from "./manifest.ts";
import type { ThreadCode } from "./thread-port.ts";

export function extensionWorkerUrl(role: "worker" | "compiler"): URL {
	const location: string | undefined = import.meta.url;
	if (isStandaloneBinary) return new URL(`./extension-${role}.cjs`, pathToFileURL(process.execPath));
	if (isBundledCli) return new URL(`./extension-${role}.js`, location);
	return new URL(`./thread-${role}.${location?.endsWith(".ts") ? "ts" : "js"}`, location);
}

type Result = ThreadCode | undefined;
const pending = new Map<string, (result: Result) => void>();
// Process-local, so compiler options and the bridge version cannot change under the cache.
const cache = new Map<string, Promise<Result>>();
let worker: Worker | undefined;
let timer: NodeJS.Timeout | undefined;

function stop(compiler: Worker): void {
	if (worker !== compiler) return;
	worker = undefined;
	clearTimeout(timer);
	void compiler.terminate();
	for (const [key, resolve] of pending) {
		cache.delete(key);
		resolve(undefined);
	}
	pending.clear();
}

function start(): Worker {
	const compiler = new Worker(extensionWorkerUrl("compiler"), { execArgv: [], env: {} });
	compiler.once("error", () => stop(compiler));
	compiler.once("exit", () => stop(compiler));
	compiler.on("message", ({ id, result }: { id: string; result: Result }) => {
		if (worker !== compiler) return;
		pending.get(id)?.(result && Object.freeze(result));
		pending.delete(id);
		if (!pending.size) {
			clearTimeout(timer);
			timer = setTimeout(() => stop(compiler), 250);
			timer.unref();
			compiler.unref();
		}
	});
	return compiler;
}

async function compile(filename: string, packaged: boolean, dependency = false) {
	const stat = statSync(filename);
	if (!stat.isFile() || stat.size > 256 * 1024) return;
	const source = readFileSync(filename, "utf8");
	if (source.length > 256 * 1024) return;
	const id = createHash("sha256")
		.update(JSON.stringify([filename, packaged, dependency, source]))
		.digest("hex");
	let task = cache.get(id);
	if (!task) {
		if (pending.size >= 64) return;
		worker ??= start();
		const compiler = worker;
		compiler.ref();
		if (!pending.size) {
			clearTimeout(timer);
			timer = setTimeout(() => stop(compiler), 15000);
		}
		const { promise, resolve } = Promise.withResolvers<Result>();
		task = promise;
		pending.set(id, resolve);
		cache.set(id, task);
		if (cache.size > 64) {
			for (const key of cache.keys()) {
				if (!pending.has(key)) {
					cache.delete(key);
					break;
				}
			}
		}
		compiler.postMessage({ id, filename, source, packaged, dependency });
	}
	const compiled = await task;
	if (compiled) return { compiled, id };
}

export interface ThreadSource {
	readonly entryPath: string;
	readonly pkg?: PackageExtension;
	readonly compiled?: ThreadCode;
	readonly id?: string;
	readonly modules?: ReadonlyMap<string, string>;
}

/** Only the inspected snapshot may run. Re-read package metadata and source on each admission. */
export async function inspectThreadSource(path: string, installed: boolean): Promise<ThreadSource | undefined> {
	const directory = statSync(path).isDirectory();
	const pkg = directory ? readPackageManifest(path) : undefined;
	if (directory && !pkg) return;
	const entryPath = pkg?.entryPath ?? realpathSync(path);
	if (pkg?.thread && /\.[cm]?js$/.test(entryPath)) return { pkg, entryPath };
	if (installed || !entryPath.endsWith(".ts")) return;
	const result = await compile(entryPath, !!pkg);
	if (!result) return;
	if (result.compiled.mode !== "review-engine") return { pkg, entryPath, ...result };
	// Only flat sibling imports are admitted. Snapshot all dependencies, but do not ship them to idle threads.
	const root = dirname(entryPath);
	const modules = new Map<string, string>();
	const hash = createHash("sha256").update(result.id);
	let bytes = 0;
	const visit = async (name: string, depth: number): Promise<void> => {
		if (modules.has(name)) return;
		if (depth > 12 || modules.size >= 32) throw new Error("Review module graph too large");
		const filename = join(root, name);
		if (realpathSync(filename) !== filename) throw new Error("Expected a direct review module");
		const child = await compile(filename, false, true);
		if (!child) throw new Error("Unsupported review module");
		bytes += Buffer.byteLength(child.compiled.code);
		if (bytes > 1024 * 1024) throw new Error("Review module graph too large");
		hash.update(child.id);
		modules.set(name, child.compiled.code);
		for (const item of child.compiled.imports ?? []) await visit(item, depth + 1);
	};
	for (const name of result.compiled.imports ?? []) await visit(name, 1);
	return { pkg, entryPath, compiled: result.compiled, id: hash.digest("hex"), modules };
}
