import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LspClient, type LspClientOptions, type LspDiagnostic } from "../src/core/lsp/client.ts";
import { withFileMutationQueue } from "../src/core/tools/file-mutation-queue.ts";

interface Message {
	id?: number;
	method: string;
	params?: { textDocument?: { uri: string }; contentChanges?: Array<{ text: string }> };
}

const roots: string[] = [];
const clients: LspClient[] = [];
const diagnostic: LspDiagnostic = {
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
	severity: 1,
	message: "Current dependency error",
};

async function fixture(
	pull = false,
	requestTimeoutMs = 100,
	resolveTrackedDocumentPath?: LspClientOptions["resolveTrackedDocumentPath"],
	typescript = false,
) {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const root = mkdtempSync(join(tmpdir(), "volt-lsp-epoch-"));
	roots.push(root);
	const a = join(root, "a.foo");
	const b = join(root, "b.foo");
	writeFileSync(a, "source\n");
	writeFileSync(b, "dependency\n");
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const events = new EventEmitter();
	const messages: Message[] = [];
	const sent = new EventEmitter();
	const child = Object.assign(events, {
		stdin,
		stdout,
		stderr,
		exitCode: null as number | null,
		signalCode: null,
		kill: (): boolean => {
			child.exitCode = 0;
			stderr.end();
			events.emit("exit", 0);
			events.emit("close", 0);
			return true;
		},
	});
	function send(message: object): void {
		const body = JSON.stringify({ jsonrpc: "2.0", ...message });
		stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}
	stdin.on("data", (chunk: Buffer) => {
		const message = JSON.parse(chunk.toString().split("\r\n\r\n")[1]) as Message;
		messages.push(message);
		sent.emit("message");
		if (message.method === "initialize") {
			send({
				id: message.id,
				result: {
					serverInfo: typescript ? { name: "typescript" } : undefined,
					capabilities: pull ? { diagnosticProvider: {}, documentSymbolProvider: true } : {},
				},
			});
		}
	});
	function waitForMessage(method: string, index = 0): Promise<Message> {
		return new Promise((resolve) => {
			const check = (): void => {
				const message = messages.filter((entry) => entry.method === method)[index];
				if (!message) return;
				sent.removeListener("message", check);
				resolve(message);
			};
			sent.on("message", check);
			check();
		});
	}
	const client = new LspClient({
		serverName: "fixture",
		rootDir: root,
		command: ["fixture"],
		initializationOptions: typescript ? { runExternalCode: true } : undefined,
		requestTimeoutMs,
		resolveTrackedDocumentPath,
		serverSpawner: () => child as unknown as ChildProcess,
	});
	clients.push(client);
	await client.start();
	return {
		client,
		a,
		b,
		send,
		waitForMessage,
		publish(path: string, diagnostics = [diagnostic], version: number | null = 1): void {
			send({
				method: "textDocument/publishDiagnostics",
				params: { uri: pathToFileURL(path).toString(), diagnostics, version: version ?? undefined },
			});
		},
		async begin(signal?: AbortSignal, firstSettleMs = 1000) {
			const openCount = messages.filter((entry) => entry.method === "textDocument/didOpen").length;
			const pending = withFileMutationQueue(a, () =>
				client.getDiagnostics(a, "source\n", 1000, firstSettleMs, signal),
			);
			await waitForMessage("textDocument/didOpen", openCount);
			// The notification is synchronous inside syncContent. Let its caller
			// finish awaiting it and enter collection before performing another sync.
			await setImmediate();
			return { pending };
		},
	};
}

afterEach(() => {
	for (const client of clients.splice(0)) client.dispose();
	vi.useRealTimers();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("published diagnostics distinguish unknown from clean", () => {
	it("exposes independent per-file freshness only for current publications", async () => {
		const f = await fixture();
		await f.client.openDocument(f.a, "source\n");
		await f.client.openDocument(f.b, "dependency\n");
		f.publish(f.a, [diagnostic], 1);
		f.publish(f.b, [diagnostic], null);
		expect(f.client.getPublicationSnapshot(f.a)).toMatchObject({ freshness: "fresh", diagnostics: [diagnostic] });
		expect(f.client.getPublicationSnapshot(f.b)).toMatchObject({
			freshness: "unverified",
			diagnostics: [diagnostic],
		});
		await f.client.openDocument(f.a, "new source\n");
		expect(f.client.getPublicationSnapshot(f.a)).toBeUndefined();
		expect(f.client.getPublicationSnapshot(f.b)).toBeUndefined();
		f.publish(f.b, [], null);
		expect(f.client.getPublicationSnapshot(f.b)).toMatchObject({ freshness: "unverified", diagnostics: [] });
		f.client.dispose();
		expect(f.client.getPublicationSnapshot(f.b)).toBeUndefined();
	});
	it("requires a publication even for an open document", async () => {
		const f = await fixture();
		expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
		await f.client.openDocument(f.a, "source\n");
		expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
		f.publish(f.a, []);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([]);
		f.publish(f.a);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([diagnostic]);
	});

	for (const diagnostics of [[], [diagnostic]]) {
		it.each(["open", "change", "refresh", "close", "workspace-edit"])(
			`invalidates a ${diagnostics.length ? "failing" : "clean"} publication after dependency %s`,
			async (operation) => {
				const f = await fixture();
				await f.client.openDocument(f.a, "source\n");
				if (operation !== "open") await f.client.openDocument(f.b, "dependency\n");
				f.publish(f.a, diagnostics);
				expect(f.client.getPublishedDiagnostics(f.a)).toEqual(diagnostics);
				if (operation === "open" || operation === "change") {
					await f.client.openDocument(f.b, "changed dependency\n");
				} else if (operation === "workspace-edit") {
					writeFileSync(f.b, "changed dependency\n");
					await f.client.applyWorkspaceChanges([{ kind: "edit", path: f.b, content: "changed dependency\n" }]);
				} else {
					if (operation === "close") rmSync(f.b);
					else writeFileSync(f.b, "changed dependency\n");
					await f.client.refreshStaleDocuments(f.a);
				}
				expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
				f.publish(f.a, []);
				expect(f.client.getPublishedDiagnostics(f.a)).toEqual([]);
			},
		);
	}

	it("preserves a current clean publication across no-op synchronizations", async () => {
		const f = await fixture();
		await f.client.openDocument(f.a, "source\n");
		await f.client.openDocument(f.b, "dependency\n");
		f.publish(f.a, []);
		await f.client.openDocument(f.b, "dependency\n");
		await f.client.refreshStaleDocuments();
		await f.client.applyWorkspaceChanges([]);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([]);
	});

	it("does not restore invalidated evidence from a wrong-version or malformed publication", async () => {
		const f = await fixture();
		await f.client.openDocument(f.a, "source\n");
		f.publish(f.a, []);
		await f.client.openDocument(f.a, "replacement\n");
		f.publish(f.a, [], 1);
		f.publish(f.a, [], 3);
		f.send({
			method: "textDocument/publishDiagnostics",
			params: { uri: pathToFileURL(f.a).toString(), diagnostics: [{}] },
		});
		expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
		f.publish(f.a, [], 2);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([]);
	});

	it("drops the baseline when a document closes and reopens", async () => {
		const f = await fixture();
		await f.client.openDocument(f.a, "source\n");
		f.publish(f.a, []);
		rmSync(f.a);
		await f.client.refreshStaleDocuments();
		expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
		writeFileSync(f.a, "source\n");
		await f.client.openDocument(f.a, "source\n");
		expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
	});
});

describe("TypeScript mapper evidence", () => {
	it("does not use empty publications as clean baselines, even on a cache hit", async () => {
		const f = await fixture(false, 100, undefined, true);
		const { pending } = await f.begin();
		f.publish(f.a, []);
		expect(await pending).toMatchObject({ outcome: "unavailable", source: "push", freshness: "unknown" });
		expect(f.client.getContentPublication(f.a, "source\n")).toBeUndefined();
		expect(f.client.getPublicationSnapshot(f.a)).toBeUndefined();
		expect(await f.client.getDiagnostics(f.a, "source\n", 0)).toMatchObject({
			outcome: "unavailable",
			source: "cache",
		});
		f.publish(f.a);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([diagnostic]);
	});

	it("reports a config error arriving after the empty file pull without counting it as a finding", async () => {
		const f = await fixture(true, 100, undefined, true);
		const { pending } = await f.begin();
		f.send({ id: (await f.waitForMessage("textDocument/diagnostic")).id, result: { kind: "full", items: [] } });
		f.send({ id: (await f.waitForMessage("textDocument/documentSymbol")).id, result: [] });
		await setImmediate();
		f.publish(
			join(dirname(f.a), "jsconfig.json"),
			[{ ...diagnostic, source: "ts", code: 18099, message: "Mapper failed to start" }],
			null,
		);
		expect(await pending).toMatchObject({
			outcome: "unavailable",
			reason: "content-mapper-error",
			freshness: "unknown",
			diagnosticCount: 0,
			text: expect.stringContaining("jsconfig.json (TS18099): Mapper failed to start"),
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not accept symbol evidence after another document sync", async () => {
		const f = await fixture(true, 100, undefined, true);
		const { pending } = await f.begin();
		f.send({ id: (await f.waitForMessage("textDocument/diagnostic")).id, result: { kind: "full", items: [] } });
		const symbols = await f.waitForMessage("textDocument/documentSymbol");
		await f.client.openDocument(f.b, "changed\n");
		f.send({ id: symbols.id, result: [{ name: "greeting", range: diagnostic.range }] });
		const current = await f.waitForMessage("textDocument/diagnostic", 1);
		f.send({ id: current.id, result: { kind: "full", items: [diagnostic] } });
		expect(await pending).toMatchObject({ outcome: "success", freshness: "fresh", diagnostics: [diagnostic] });
	});
});

describe("diagnostics recover after client-wide synchronization", () => {
	it.each([
		["change", "unchanged"],
		["close", "unchanged"],
		["change", "change"],
		["change", "close"],
		["close", "change"],
		["close", "close"],
	])("collects refresh diagnostics after %s of B with later %s C", async (operation, laterOperation) => {
		const gate = new EventEmitter();
		const blocked = once(gate, "blocked");
		const released = once(gate, "release");
		let c = "";
		const f = await fixture(false, 100, async (path) => {
			if (path === c) {
				gate.emit("blocked");
				await released;
			}
			return path;
		});
		c = join(dirname(f.b), "c.foo");
		writeFileSync(c, "later dependency\n");
		await f.client.openDocument(f.a, "source\n");
		await f.client.openDocument(f.b, "dependency\n");
		await f.client.openDocument(c, "later dependency\n");
		if (operation === "change") writeFileSync(f.b, "changed dependency\n");
		else rmSync(f.b);
		if (laterOperation === "change") writeFileSync(c, "changed later dependency\n");
		else if (laterOperation === "close") rmSync(c);

		const pending = f.client.getDiagnostics(f.a, "source\n", 0);
		await f.waitForMessage(operation === "change" ? "textDocument/didChange" : "textDocument/didClose");
		await blocked;
		// The server responds to B while refresh awaits C. It does not publish
		// again for the final watched-files notification.
		f.publish(f.a);
		expect(f.client.getPublishedDiagnostics(f.a)).toEqual([diagnostic]);
		gate.emit("release");
		const result = await pending;
		await f.waitForMessage("workspace/didChangeWatchedFiles");
		if (laterOperation === "unchanged") {
			expect(result).toMatchObject({
				outcome: "success",
				source: "push",
				freshness: "fresh",
				diagnostics: [diagnostic],
			});
			expect(f.client.getPublishedDiagnostics(f.a)).toEqual([diagnostic]);
		} else {
			expect(result).toMatchObject({ outcome: "timeout", freshness: "stale", diagnostics: [] });
			expect(f.client.getPublishedDiagnostics(f.a)).toBeUndefined();
		}
		expect(vi.getTimerCount()).toBe(0);
	});

	it("preserves cached diagnostics when refresh finds no content changes", async () => {
		const f = await fixture();
		await f.client.openDocument(f.a, "source\n");
		await f.client.openDocument(f.b, "dependency\n");
		f.publish(f.a);
		expect(await f.client.getDiagnostics(f.a, "source\n", 0)).toMatchObject({
			outcome: "success",
			source: "cache",
			diagnostics: [diagnostic],
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(["open", "change"])("accepts A's current publication after a concurrent %s of B", async (operation) => {
		const f = await fixture();
		if (operation === "change") await f.client.openDocument(f.b, "dependency\n");
		const { pending } = await f.begin();
		await withFileMutationQueue(f.b, () => f.client.openDocument(f.b, "changed dependency\n"));
		f.publish(f.a);
		expect(await pending).toMatchObject({
			outcome: "success",
			source: "push",
			freshness: "fresh",
			diagnostics: [diagnostic],
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("collects both disjoint files sharing the client", async () => {
		const f = await fixture();
		const { pending: a } = await f.begin();
		const b = withFileMutationQueue(f.b, () => f.client.getDiagnostics(f.b, "dependency\n", 1000));
		await f.waitForMessage("textDocument/didOpen", 1);
		await setImmediate();
		f.publish(f.a);
		f.publish(f.b, []);
		expect(await a).toMatchObject({ outcome: "success", diagnostics: [diagnostic] });
		expect(await b).toMatchObject({ outcome: "empty", freshness: "fresh", diagnostics: [] });
	});

	it("does not reuse a publication invalidated during its unversioned grace window", async () => {
		const f = await fixture();
		const { pending } = await f.begin();
		f.publish(f.a, [diagnostic], null);
		await vi.advanceTimersByTimeAsync(0);
		await f.client.openDocument(f.b, "dependency\n");
		let completed = false;
		void pending.then(() => {
			completed = true;
		});
		await vi.advanceTimersByTimeAsync(250);
		expect(completed).toBe(false);
		f.publish(f.a, []);
		expect(await pending).toMatchObject({ outcome: "empty", freshness: "fresh", diagnostics: [] });
	});

	it("times out rather than returning a stale dependency publication", async () => {
		const f = await fixture();
		const { pending } = await f.begin();
		f.publish(f.a, [diagnostic], null);
		await vi.advanceTimersByTimeAsync(0);
		await f.client.openDocument(f.b, "dependency\n");
		await vi.advanceTimersByTimeAsync(1000);
		expect(await pending).toMatchObject({ outcome: "timeout", freshness: "stale", diagnostics: [] });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps unversioned publications unverified and gives recovery its grace window", async () => {
		const f = await fixture();
		const { pending } = await f.begin();
		await f.client.openDocument(f.b, "dependency\n");
		f.publish(f.a, [diagnostic], null);
		let completed = false;
		void pending.then(() => {
			completed = true;
		});
		await vi.advanceTimersByTimeAsync(249);
		expect(completed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await pending).toMatchObject({ outcome: "success", freshness: "unverified", diagnostics: [diagnostic] });
	});

	it("rejects wrong document versions after recovery", async () => {
		const f = await fixture();
		const { pending } = await f.begin();
		await f.client.openDocument(f.b, "dependency\n");
		f.publish(f.a, [diagnostic], 0);
		f.publish(f.a, [diagnostic], 2);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await pending).toMatchObject({ outcome: "timeout", diagnostics: [] });
	});

	it.each([false, true])("never recovers using replacement content (pull=%s)", async (pull) => {
		const f = await fixture(pull);
		const { pending } = await f.begin();
		await f.client.openDocument(f.a, "replacement\n");
		if (pull) {
			const request = await f.waitForMessage("textDocument/diagnostic");
			f.send({ id: request.id, result: { kind: "full", items: [diagnostic] } });
		}
		f.publish(f.a, [diagnostic], 2);
		expect(await pending).toMatchObject({ outcome: "timeout", diagnostics: [] });
	});

	it.each(["cancel", "exit"])("honors %s while recovering", async (termination) => {
		const f = await fixture();
		const controller = new AbortController();
		const { pending } = await f.begin(controller.signal);
		f.publish(f.a, [diagnostic], null);
		await vi.advanceTimersByTimeAsync(0);
		await f.client.openDocument(f.b, "dependency\n");
		await vi.advanceTimersByTimeAsync(250);
		if (termination === "cancel") controller.abort();
		else f.client.dispose();
		expect(await pending).toMatchObject({
			outcome: termination === "cancel" ? "cancelled" : "unavailable",
			diagnostics: [],
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([1000, 1500])("does not reset the %sms deadline under repeated epoch changes", async (budget) => {
		const f = await fixture();
		const { pending } = await f.begin(undefined, budget);
		let completed = false;
		void pending.then(() => {
			completed = true;
		});
		for (let elapsed = 0; elapsed < budget; elapsed += 100) {
			await f.client.openDocument(f.b, `dependency ${elapsed}\n`);
			f.publish(f.a, [diagnostic], null);
			await vi.advanceTimersByTimeAsync(100);
			if (elapsed + 100 < budget) expect(completed).toBe(false);
		}
		expect(completed).toBe(true);
		expect(await pending).toMatchObject({ outcome: "success", freshness: "unverified" });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("reissues superseded pulls against the latest epoch", async () => {
		const f = await fixture(true);
		const { pending } = await f.begin();
		for (let index = 0; index < 3; index++) {
			const request = await f.waitForMessage("textDocument/diagnostic", index);
			await f.client.openDocument(f.b, `dependency ${index}\n`);
			f.send({ id: request.id, result: { kind: "full", items: [] } });
		}
		const current = await f.waitForMessage("textDocument/diagnostic", 3);
		f.send({ id: current.id, result: { kind: "full", items: [diagnostic] } });
		expect(await pending).toMatchObject({
			outcome: "success",
			source: "pull",
			freshness: "fresh",
			diagnostics: [diagnostic],
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("caps pull retries at the original two-request budget", async () => {
		const f = await fixture(true, 100);
		const { pending } = await f.begin();
		for (let index = 0; index < 4; index++) {
			const request = await f.waitForMessage("textDocument/diagnostic", index);
			await vi.advanceTimersByTimeAsync(40);
			await f.client.openDocument(f.b, `dependency ${index}\n`);
			f.send({ id: request.id, result: { kind: "full", items: [] } });
		}
		await f.waitForMessage("textDocument/diagnostic", 4);
		await vi.advanceTimersByTimeAsync(40);
		expect(await pending).toMatchObject({ outcome: "timeout", reason: "request-deadline", diagnostics: [] });
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("disk refresh leaves documents held by an in-flight baseline", () => {
	it.each(["edited", "deleted"])("keeps the collected snapshot when the file on disk is %s", async (operation) => {
		const f = await fixture();
		const pending = f.client.getBaselineDiagnostics(f.a, "before edit\n", 1000);
		await f.waitForMessage("textDocument/didOpen");
		if (operation === "deleted") rmSync(f.a);
		expect(await f.client.refreshStaleDocuments(f.b)).toEqual([]);
		f.publish(f.a);
		expect(await pending).toMatchObject({
			outcome: "success",
			source: "push",
			freshness: "fresh",
			diagnostics: [diagnostic],
		});
		expect(await f.client.refreshStaleDocuments()).toEqual([f.a]);
		expect(f.client.isDocumentOpen(f.a)).toBe(operation === "edited");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("skips a document whose collection starts while the refresh reads it", async () => {
		const gate = new EventEmitter();
		const blocked = once(gate, "blocked");
		const released = once(gate, "release");
		let gated = false;
		const f = await fixture(false, 100, async (path) => {
			if (!gated && path.endsWith("a.foo")) {
				gated = true;
				gate.emit("blocked");
				await released;
			}
			return path;
		});
		await f.client.openDocument(f.a, "source\n");
		writeFileSync(f.a, "edited source\n");
		const refresh = f.client.refreshStaleDocuments(f.b);
		await blocked;
		const pending = f.client.getBaselineDiagnostics(f.a, "source\n", 1000);
		gate.emit("release");
		expect(await refresh).toEqual([]);
		f.publish(f.a);
		expect(await pending).toMatchObject({ outcome: "success", diagnostics: [diagnostic] });
		// The skipped refresh left the stat evidence stale, so this one re-reads the edit.
		expect(await f.client.refreshStaleDocuments()).toEqual([f.a]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("baseline and current collections never share the server", () => {
	it("collects a current check only after an in-flight baseline, against the restored document", async () => {
		const f = await fixture();
		await f.client.openDocument(f.b, "dependency\n");
		// The file on disk already holds the edit; the baseline syncs the pre-edit content.
		writeFileSync(f.a, "edited source\n");
		const baseline = f.client.getBaselineDiagnostics(f.a, "source\n", 1000);
		await f.waitForMessage("textDocument/didOpen", 1);
		const current = f.client.getDiagnostics(f.b, "dependency\n", 1000);
		// Computed while A holds its pre-edit content: must not complete B's check.
		f.publish(f.b);
		f.publish(f.a);
		expect(await baseline).toMatchObject({ outcome: "success", freshness: "fresh", diagnostics: [diagnostic] });
		const restore = await f.waitForMessage("textDocument/didChange");
		expect(restore.params?.contentChanges).toEqual([{ text: "edited source\n" }]);
		f.publish(f.b, []);
		expect(await current).toMatchObject({ outcome: "empty", source: "push", freshness: "fresh", diagnostics: [] });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("starts a baseline only after in-flight current checks return", async () => {
		const refreshed: string[] = [];
		const f = await fixture(false, 100, async (path) => {
			refreshed.push(path);
			return path;
		});
		await f.client.openDocument(f.b, "dependency\n");
		writeFileSync(f.b, "changed dependency\n");
		const current = f.client.getDiagnostics(f.b, "changed dependency\n", 1000);
		await f.waitForMessage("textDocument/didChange");
		writeFileSync(f.a, "edited source\n");
		const baseline = f.client.getBaselineDiagnostics(f.a, "source\n", 1000);
		// Admitted, the baseline would already have refreshed B on its way to syncing A.
		await setImmediate();
		expect(refreshed).toEqual([]);
		f.publish(f.b, [], 2);
		expect(await current).toMatchObject({ outcome: "empty", source: "push", freshness: "fresh", diagnostics: [] });
		await f.waitForMessage("textDocument/didOpen", 1);
		expect(refreshed).toEqual([f.b]);
		f.publish(f.a);
		expect(await baseline).toMatchObject({ outcome: "success", freshness: "fresh", diagnostics: [diagnostic] });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("drops a check cancelled while it waits and leaves the server free for the next baseline", async () => {
		const f = await fixture();
		await f.client.openDocument(f.b, "dependency\n");
		writeFileSync(f.a, "edited source\n");
		const baseline = f.client.getBaselineDiagnostics(f.a, "source\n", 1000);
		await f.waitForMessage("textDocument/didOpen", 1);
		const controller = new AbortController();
		const cancelled = f.client.getDiagnostics(f.b, "dependency\n", 1000, undefined, controller.signal);
		controller.abort();
		await expect(cancelled).rejects.toMatchObject({ outcome: "cancelled" });
		f.publish(f.a);
		expect(await baseline).toMatchObject({ outcome: "success", diagnostics: [diagnostic] });
		// A turn kept by the cancelled current check would never admit this baseline.
		const next = f.client.getBaselineDiagnostics(f.b, "old dependency\n", 1000);
		// The refresh restores A first, then the baseline syncs B.
		const sync = await f.waitForMessage("textDocument/didChange", 1);
		expect(sync.params?.contentChanges).toEqual([{ text: "old dependency\n" }]);
		f.publish(f.b, [diagnostic], 2);
		expect(await next).toMatchObject({ outcome: "success", freshness: "fresh", diagnostics: [diagnostic] });
		expect(vi.getTimerCount()).toBe(0);
	});
});
