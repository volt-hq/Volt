import { existsSync, type FSWatcher, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { isModelCatalogSourceWatchEvent, startModelCatalogWatcher } from "../src/core/model-catalog-watcher.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import type { RpcCloseHandler, RpcTransport } from "../src/core/protocol/transport/transport.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createFakeConversation, createFakeHost } from "./utilities/fake-conversation-host.ts";

describe("model catalog watcher", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "volt-model-catalog-"));
		// Keep anthropic availability driven by auth.json alone in this test process.
		vi.stubEnv("ANTHROPIC_API_KEY", "");
		vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(agentDir, { recursive: true, force: true });
	});

	function createRegistry(): ModelRegistry {
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		return ModelRegistry.create(authStorage, join(agentDir, "models.json"));
	}

	function saveApiKeyFromAnotherProcess(key: string): void {
		// A separate AuthStorage instance simulates another CLI process writing auth.json.
		AuthStorage.create(join(agentDir, "auth.json")).set("anthropic", { type: "api_key", key });
	}

	function createManualDirectoryWatcher(): {
		emit(eventType: "rename" | "change", fileName: string | null): void;
		watchDirectory: NonNullable<Parameters<typeof startModelCatalogWatcher>[0]["watchDirectory"]>;
	} {
		let listener: ((eventType: "rename" | "change", fileName: string | null) => void) | undefined;
		const fakeWatcher = {
			close: vi.fn(),
			on: vi.fn(function (this: FSWatcher) {
				return this;
			}),
			unref: vi.fn(function (this: FSWatcher) {
				return this;
			}),
		} as unknown as FSWatcher;
		return {
			emit(eventType, fileName) {
				if (!listener) {
					throw new Error("model catalog watcher listener was not installed");
				}
				listener(eventType, fileName);
			},
			watchDirectory: (_path, installedListener) => {
				listener = installedListener;
				return fakeWatcher;
			},
		};
	}

	test("reconciles destination-only and unnamed directory rename events", () => {
		expect(isModelCatalogSourceWatchEvent("rename", "auth.json.bak")).toBe(true);
		expect(isModelCatalogSourceWatchEvent("rename", "unrelated.tmp")).toBe(true);
		expect(isModelCatalogSourceWatchEvent("change", null)).toBe(true);
		expect(isModelCatalogSourceWatchEvent("change", "settings.json")).toBe(false);
	});

	test("ignores a lock on a file coming and going, which is not a change to the file", async () => {
		expect(isModelCatalogSourceWatchEvent("rename", "auth.json.lock")).toBe(false);
		expect(isModelCatalogSourceWatchEvent("change", "auth.json.lock")).toBe(false);
		expect(isModelCatalogSourceWatchEvent("rename", "models.json.lock")).toBe(false);

		const registry = createRegistry();
		saveApiKeyFromAnotherProcess("sk-original");
		registry.refreshFromDisk();
		const refreshFromDisk = vi.spyOn(registry, "refreshFromDisk");
		const stop = startModelCatalogWatcher({
			agentDir,
			getModelRegistry: () => registry,
			onCatalogChanged: vi.fn(),
			debounceMs: 25,
		});
		try {
			saveApiKeyFromAnotherProcess("sk-rotated");
			await vi.waitFor(() => expect(refreshFromDisk).toHaveBeenCalled(), { timeout: 5000 });
			await new Promise((resolve) => setTimeout(resolve, 100));
			const settled = refreshFromDisk.mock.calls.length;

			// Another process locks auth.json and changes nothing.
			const lockPath = join(agentDir, "auth.json.lock");
			mkdirSync(lockPath);
			await new Promise((resolve) => setTimeout(resolve, 100));
			rmSync(lockPath, { recursive: true });
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(refreshFromDisk).toHaveBeenCalledTimes(settled);
		} finally {
			stop();
		}
	});

	test("explicit registry refresh preserves only the recognized auth.json.bak move", async () => {
		const registry = createRegistry();
		saveApiKeyFromAnotherProcess("sk-original");
		registry.refreshFromDisk();
		const authPath = join(agentDir, "auth.json");
		const backupPath = join(agentDir, "auth.json.bak");
		renameSync(authPath, backupPath);

		registry.refreshFromDisk();
		expect(await registry.authStorage.getApiKey("anthropic")).toBe("sk-original");

		rmSync(backupPath);
		registry.refreshFromDisk();
		expect(await registry.authStorage.getApiKey("anthropic")).toBeUndefined();
	});

	test("notifies when a login saved by another process changes the catalog", async () => {
		const registry = createRegistry();
		expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(false);

		const onCatalogChanged = vi.fn();
		const stop = startModelCatalogWatcher({
			agentDir,
			getModelRegistry: () => registry,
			onCatalogChanged,
			debounceMs: 25,
		});

		try {
			saveApiKeyFromAnotherProcess("sk-test");

			await vi.waitFor(
				() => {
					expect(onCatalogChanged).toHaveBeenCalledTimes(1);
				},
				{ timeout: 5000 },
			);
			expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(true);
		} finally {
			stop();
		}
	});

	test("does not notify when an auth.json rewrite keeps the catalog unchanged", async () => {
		const registry = createRegistry();
		saveApiKeyFromAnotherProcess("sk-original");
		registry.refreshFromDisk();

		const refreshFromDisk = vi.spyOn(registry, "refreshFromDisk");
		const onCatalogChanged = vi.fn();
		const stop = startModelCatalogWatcher({
			agentDir,
			getModelRegistry: () => registry,
			onCatalogChanged,
			debounceMs: 25,
		});

		try {
			saveApiKeyFromAnotherProcess("sk-rotated");

			await vi.waitFor(
				() => {
					expect(refreshFromDisk).toHaveBeenCalled();
				},
				{ timeout: 5000 },
			);
			expect(onCatalogChanged).not.toHaveBeenCalled();
		} finally {
			stop();
		}
	});

	test("does not drop the catalog when auth.json is temporarily moved", async () => {
		const registry = createRegistry();
		saveApiKeyFromAnotherProcess("sk-original");
		registry.refreshFromDisk();
		expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(true);

		const refreshFromDisk = vi.spyOn(registry, "refreshFromDisk");
		const onCatalogChanged = vi.fn();
		const manualWatcher = createManualDirectoryWatcher();
		const stop = startModelCatalogWatcher({
			agentDir,
			getModelRegistry: () => registry,
			onCatalogChanged,
			debounceMs: 25,
			watchDirectory: manualWatcher.watchDirectory,
		});

		try {
			const authPath = join(agentDir, "auth.json");
			const backupPath = join(agentDir, "auth.json.bak");
			renameSync(authPath, backupPath);
			manualWatcher.emit("rename", "auth.json.bak");

			await vi.waitFor(
				() => {
					expect(refreshFromDisk).toHaveBeenCalled();
				},
				{ timeout: 5000 },
			);
			expect(existsSync(join(agentDir, "auth.json"))).toBe(false);
			expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(true);
			expect(onCatalogChanged).not.toHaveBeenCalled();

			AuthStorage.create(backupPath).set("anthropic", { type: "api_key", key: "restored-key" });
			renameSync(backupPath, authPath);
			manualWatcher.emit("rename", "auth.json");
			await vi.waitFor(() => expect(refreshFromDisk).toHaveBeenCalledTimes(2), { timeout: 5000 });
			expect(await registry.authStorage.getApiKey("anthropic")).toBe("restored-key");
			expect(onCatalogChanged).not.toHaveBeenCalled();
		} finally {
			stop();
		}
	});

	test("revokes the catalog when auth.json is deleted without the recognized backup", async () => {
		const registry = createRegistry();
		saveApiKeyFromAnotherProcess("sk-original");
		registry.refreshFromDisk();
		expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(true);

		const refreshFromDisk = vi.spyOn(registry, "refreshFromDisk");
		const onCatalogChanged = vi.fn();
		const manualWatcher = createManualDirectoryWatcher();
		const stop = startModelCatalogWatcher({
			agentDir,
			getModelRegistry: () => registry,
			onCatalogChanged,
			debounceMs: 25,
			watchDirectory: manualWatcher.watchDirectory,
		});

		try {
			rmSync(join(agentDir, "auth.json"));
			manualWatcher.emit("rename", "auth.json");

			await vi.waitFor(() => expect(refreshFromDisk).toHaveBeenCalledOnce(), { timeout: 5000 });
			expect(registry.getAvailable().some((model) => model.provider === "anthropic")).toBe(false);
			expect(await registry.authStorage.getApiKey("anthropic")).toBeUndefined();
			expect(onCatalogChanged).toHaveBeenCalledOnce();
		} finally {
			stop();
		}
	});

	test("is a no-op without an agent dir", () => {
		const getModelRegistry = vi.fn(() => createRegistry());
		const onCatalogChanged = vi.fn();
		const watchDirectory = vi.fn();
		const stop = startModelCatalogWatcher({
			agentDir: undefined,
			getModelRegistry,
			onCatalogChanged,
			watchDirectory,
		});
		stop();
		expect(watchDirectory).not.toHaveBeenCalled();
		expect(getModelRegistry).not.toHaveBeenCalled();
		expect(onCatalogChanged).not.toHaveBeenCalled();
	});

	test("rpc mode tells connected clients the models changed when logins change on disk", async () => {
		const registry = createRegistry();
		const session = {
			attachExtensionClient: vi.fn(() => ({ ready: Promise.resolve(), detach: () => {} })),
			subscribe: vi.fn(() => () => {}),
			paceRuntimeEvents: vi.fn(() => () => {}),
			subscribeReloads: vi.fn(() => () => {}),
			settingsManager: { subscribeExtensionSettings: vi.fn(() => () => {}) },
			modelRegistry: registry,
			sessionId: "session-1",
		};
		const { host } = createFakeHost();
		const { conversation } = createFakeConversation(session, { services: { agentDir } });

		let closeHandler: RpcCloseHandler | undefined;
		let lineHandler: ((line: string) => void | Promise<void>) | undefined;
		const writes: Record<string, unknown>[] = [];
		const transport: RpcTransport = {
			write: vi.fn((value) => {
				writes.push(value as Record<string, unknown>);
			}),
			onLine: vi.fn((handler) => {
				lineHandler = handler;
				return vi.fn();
			}),
			onClose: vi.fn((handler) => {
				closeHandler = handler;
				return vi.fn();
			}),
			waitForBackpressure: vi.fn(async () => {}),
			flush: vi.fn(async () => {}),
			close: vi.fn(async () => {}),
		};

		let ready: () => void = () => {};
		const readyPromise = new Promise<void>((resolve) => {
			ready = resolve;
		});
		const modePromise = runRpcMode(host, conversation, { transport, onReady: ready });
		await lineHandler?.(
			JSON.stringify({
				type: "hello",
				protocol: 1,
				client: { name: "test", version: "1" },
				accepts: { hostRequests: [] },
			}),
		);
		await readyPromise;

		try {
			saveApiKeyFromAnotherProcess("sk-test");

			await vi.waitFor(
				() => {
					expect(writes).toContainEqual({ type: "changed", catalog: "models" });
				},
				{ timeout: 5000 },
			);
		} finally {
			closeHandler?.();
			await modePromise;
		}
	});
});
