import { type ChildProcess, execFileSync, fork } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../../src/core/session-manager.ts";
import {
	acquireSharedSQLiteSessionStore,
	digestSessionStoreTransactionPayload,
	SESSION_STORE_BUSY_TIMEOUT_MS,
	SESSION_STORE_DATABASE_FILENAME,
	SESSION_STORE_READ_ENTRIES_MAX,
	SESSION_STORE_SCHEMA_VERSION,
	type SessionStoreApplyTransactionInput,
	type SessionStoreCreateSessionInput,
	type SessionStoreInfo,
	type SessionStoreJsonValue,
	type SessionStoreTransactionPayload,
	SQLiteSessionStoreClient,
	type SQLiteSessionStoreLease,
} from "../../src/core/session-store/index.ts";
import { SESSION_STORE_SCHEMA_SQL } from "../../src/core/session-store/schema.ts";
import { matchSession, parseSearchQuery } from "../../src/modes/interactive/components/session-selector-search.ts";
import { createClientInputSemanticDigest } from "../utilities/client-input-digest.ts";
import type { OpenStoreChildRequest, OpenStoreChildResponse } from "./open-store-child.ts";
import { foreignOpenPreservesWalIndex } from "./wal-index-probe.ts";

const CREATED_AT = "2026-08-31T12:00:00.000Z";
const UPDATED_AT = "2026-08-31T12:01:00.000Z";
const OPEN_STORE_CHILD_PATH = resolve(__dirname, "open-store-child.ts");
const OPEN_STORE_CHILD_COUNT = 8;
const OPEN_STORE_CHILD_TIMEOUT_MS = 10_000;

interface OpenStoreChildHandle {
	readonly child: ChildProcess;
	readonly stderr: () => string;
}

interface StoreSchemaState {
	readonly userVersion: number;
	readonly objectNames: readonly string[];
}

function generationFor(id: string): string {
	return `generation:${id}:1`;
}

const roots: string[] = [];
const clients: SQLiteSessionStoreClient[] = [];
const leases: SQLiteSessionStoreLease[] = [];
const openStoreChildren = new Set<OpenStoreChildHandle>();

function makeSessionDirectory(): string {
	const root = mkdtempSync(join(tmpdir(), "volt-session-store-"));
	roots.push(root);
	return join(root, "sessions");
}

function createInput(id = "session-1", sessionGeneration = generationFor(id)): SessionStoreCreateSessionInput {
	return {
		id,
		sessionGeneration,
		formatVersion: 5,
		cwd: "/workspace/project",
		createdAt: CREATED_AT,
		parentSessionDirectory: null,
		parentStoreId: null,
		parentSessionId: null,
		parentSessionGeneration: null,
		origin: null,
	};
}

function emptyPayload(
	overrides: Partial<SessionStoreTransactionPayload["session"]> = {},
): SessionStoreTransactionPayload {
	return {
		session: {
			updatedAt: CREATED_AT,
			startingGitContextRecorded: false,
			startingGitContext: null,
			name: null,
			visible: false,
			leafId: null,
			messageCount: 0,
			firstMessage: "",
			...overrides,
		},
		entries: [],
		clientInputs: [],
		searchChunks: [],
	};
}

function entryWrite(entry: SessionStoreJsonValue): SessionStoreTransactionPayload["entries"][number] {
	return { entry };
}

function userMessageEntry(
	id: string,
	ordinal: number,
	timestamp: string,
	content: string,
	parentId: string | null = null,
): SessionStoreTransactionPayload["entries"][number] {
	return entryWrite({
		type: "message",
		id,
		parentId,
		timestamp,
		ordinal,
		message: { role: "user", content, timestamp: Date.parse(timestamp) },
	});
}

function searchablePayload(
	texts: readonly string[],
	options: { readonly updatedAt?: string; readonly name?: string } = {},
): SessionStoreTransactionPayload {
	const updatedAt = options.updatedAt ?? UPDATED_AT;
	const entries: SessionStoreTransactionPayload["entries"][number][] = [];
	let parentId: string | null = null;
	if (options.name !== undefined) {
		parentId = "session-info";
		entries.push(
			entryWrite({
				type: "session_info",
				id: parentId,
				parentId: null,
				timestamp: CREATED_AT,
				ordinal: 1,
				name: options.name,
			}),
		);
	}
	const searchChunks = texts.map((text, chunkIndex) => {
		const entryId = `message-${chunkIndex + 1}`;
		entries.push(userMessageEntry(entryId, entries.length + 1, updatedAt, text, parentId));
		parentId = entryId;
		return { chunkIndex, entryId, text };
	});
	return {
		session: {
			updatedAt: texts.length === 0 ? CREATED_AT : updatedAt,
			startingGitContextRecorded: false,
			startingGitContext: null,
			name: options.name ?? null,
			visible: texts.length > 0,
			leafId: parentId,
			messageCount: texts.length,
			firstMessage: texts[0] ?? "",
		},
		entries,
		clientInputs: [],
		searchChunks,
	};
}

function namedPayload(name: string): SessionStoreTransactionPayload {
	return {
		...emptyPayload({ name, leafId: "session-info" }),
		entries: [
			entryWrite({
				type: "session_info",
				id: "session-info",
				parentId: null,
				timestamp: CREATED_AT,
				ordinal: 1,
				name,
			}),
		],
	};
}

function transaction(
	sessionId: string,
	expectedOrdinal: number,
	commitId: string,
	payload: SessionStoreTransactionPayload,
): SessionStoreApplyTransactionInput {
	return {
		sessionId,
		sessionGeneration: generationFor(sessionId),
		expectedOrdinal,
		commitId,
		digest: digestSessionStoreTransactionPayload(payload),
		payload,
	};
}

interface ContinuationSessionFixture {
	readonly id: string;
	readonly updatedAt: string;
	readonly visible?: boolean;
	readonly input?: {
		readonly state: "accepted" | "started" | "completed" | "failed";
		readonly receiptAt: string;
		readonly queuedAt?: string;
		readonly stateAt?: string;
	};
}

async function addContinuationSession(
	client: SQLiteSessionStoreClient,
	fixture: ContinuationSessionFixture,
): Promise<void> {
	await client.createHiddenSession(createInput(fixture.id));
	const entries: Array<SessionStoreTransactionPayload["entries"][number]> = [];
	const clientInputs: Array<SessionStoreTransactionPayload["clientInputs"][number]> = [];
	const searchChunks: Array<SessionStoreTransactionPayload["searchChunks"][number]> = [];
	if (fixture.visible) {
		const entryId = `visible-${fixture.id}`;
		entries.push(userMessageEntry(entryId, 1, fixture.updatedAt, fixture.id));
		searchChunks.push({ chunkIndex: 0, entryId, text: fixture.id });
	}
	if (fixture.input) {
		const clientMessageId = `input-${fixture.id}`;
		const receiptEntryId = `receipt-${fixture.id}`;
		const input = { message: fixture.id, images: [] };
		const semanticDigest = createClientInputSemanticDigest("steer", input);
		entries.push(
			entryWrite({
				type: "client_input_receipt",
				id: receiptEntryId,
				parentId: null,
				timestamp: fixture.input.receiptAt,
				ordinal: entries.length + 1,
				clientMessageId,
				command: "steer",
				semanticDigest,
				input,
			}),
		);
		const queuedEntryId = fixture.input.queuedAt === undefined ? null : `queued-${fixture.id}`;
		if (queuedEntryId) {
			entries.push(
				entryWrite({
					type: "client_input_queued",
					id: queuedEntryId,
					parentId: null,
					timestamp: fixture.input.queuedAt!,
					ordinal: entries.length + 1,
					receiptId: receiptEntryId,
					clientMessageId,
					queuedInput: { delivery: "steer", message: fixture.id, images: [] },
				}),
			);
		}
		if (fixture.input.state !== "accepted") {
			if (!fixture.input.stateAt) throw new Error(`Missing state timestamp for ${fixture.id}`);
			entries.push(
				entryWrite({
					type: "client_input_state",
					id: `state-${fixture.id}`,
					parentId: null,
					timestamp: fixture.input.stateAt,
					ordinal: entries.length + 1,
					receiptId: receiptEntryId,
					clientMessageId,
					state: fixture.input.state,
					...(fixture.input.state === "failed" ? { error: "failed" } : {}),
				}),
			);
		}
		clientInputs.push({
			clientMessageId,
			receiptEntryId,
			command: "steer",
			origin: null,
			semanticDigest,
			input,
			queuedEntryId,
			queuedInput: queuedEntryId ? { delivery: "steer", message: fixture.id, images: [] } : null,
			state: fixture.input.state,
			error: fixture.input.state === "failed" ? "failed" : null,
			canonicalEntryId: null,
		});
	}
	// A transaction appends at least one entry; an entry-free fixture stays the created hidden session.
	if (entries.length === 0) return;
	const payload: SessionStoreTransactionPayload = {
		...emptyPayload({
			updatedAt: fixture.visible ? fixture.updatedAt : CREATED_AT,
			visible: fixture.visible ?? false,
			leafId: fixture.visible ? `visible-${fixture.id}` : null,
			messageCount: fixture.visible ? 1 : 0,
			firstMessage: fixture.visible ? fixture.id : "",
		}),
		entries,
		clientInputs,
		searchChunks,
	};
	const result = await client.applyTransaction(transaction(fixture.id, 0, `commit-${fixture.id}`, payload));
	if (result.status !== "committed") throw new Error(`Could not seed continuation session ${fixture.id}`);
}

async function openStore(sessionDirectory = makeSessionDirectory()): Promise<SQLiteSessionStoreClient> {
	const client = await SQLiteSessionStoreClient.open(sessionDirectory);
	clients.push(client);
	return client;
}

async function acquireStore(sessionDirectory = makeSessionDirectory()): Promise<SQLiteSessionStoreLease> {
	const lease = await acquireSharedSQLiteSessionStore(sessionDirectory);
	leases.push(lease);
	return lease;
}

function mutateStoreSchema(databasePath: string, sql: string): void {
	execFileSync(
		process.execPath,
		[
			"--disable-warning=ExperimentalWarning",
			"-e",
			'const { DatabaseSync } = require("node:" + "sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); db.close();',
			databasePath,
			sql,
		],
		{ stdio: "pipe" },
	);
}

function openStoreChildResponseKind(message: unknown): OpenStoreChildResponse["kind"] | undefined {
	if (!message || typeof message !== "object" || !("kind" in message)) return undefined;
	const kind = message.kind;
	if (
		kind === "ready" ||
		kind === "opening" ||
		kind === "opened" ||
		kind === "loaded" ||
		kind === "error" ||
		kind === "closed"
	) {
		return kind;
	}
	return undefined;
}

function childFailureMessage(handle: OpenStoreChildHandle, description: string): string {
	const stderr = handle.stderr().trim();
	return stderr ? `${description}: ${stderr}` : description;
}

function waitForOpenStoreChildResponse(
	handle: OpenStoreChildHandle,
	acceptedKinds: readonly OpenStoreChildResponse["kind"][],
	description: string,
): Promise<OpenStoreChildResponse> {
	return new Promise((resolveResponse, rejectResponse) => {
		let timeout: NodeJS.Timeout | undefined;
		const cleanup = (): void => {
			if (timeout) clearTimeout(timeout);
			handle.child.off("message", onMessage);
			handle.child.off("error", onError);
			handle.child.off("exit", onExit);
		};
		const fail = (message: string): void => {
			cleanup();
			rejectResponse(new Error(childFailureMessage(handle, message)));
		};
		const onMessage = (message: unknown): void => {
			const kind = openStoreChildResponseKind(message);
			if (!kind || !acceptedKinds.includes(kind)) return;
			cleanup();
			resolveResponse(message as OpenStoreChildResponse);
		};
		const onError = (error: Error): void => fail(`${description} failed: ${error.message}`);
		const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
			fail(`${description} exited early with code ${String(code)} and signal ${String(signal)}`);

		handle.child.on("message", onMessage);
		handle.child.once("error", onError);
		handle.child.once("exit", onExit);
		timeout = setTimeout(
			() => fail(`${description} exceeded ${OPEN_STORE_CHILD_TIMEOUT_MS}ms`),
			OPEN_STORE_CHILD_TIMEOUT_MS,
		);
	});
}

function waitForOpenStoreChildExit(
	handle: OpenStoreChildHandle,
	timeoutMs = OPEN_STORE_CHILD_TIMEOUT_MS,
): Promise<void> {
	if (handle.child.exitCode !== null || handle.child.signalCode !== null) return Promise.resolve();
	return new Promise((resolveExit, rejectExit) => {
		const cleanup = (): void => {
			clearTimeout(timeout);
			handle.child.off("exit", onExit);
		};
		const onExit = (): void => {
			cleanup();
			resolveExit();
		};
		const timeout = setTimeout(() => {
			cleanup();
			rejectExit(new Error(childFailureMessage(handle, `Child exit exceeded ${timeoutMs}ms`)));
		}, timeoutMs);
		handle.child.once("exit", onExit);
	});
}

function spawnOpenStoreChild(): OpenStoreChildHandle {
	let stderr = "";
	const child = fork(OPEN_STORE_CHILD_PATH, [], {
		cwd: resolve(__dirname, "../.."),
		execArgv: ["--experimental-strip-types", "--conditions=volt-source", "--disable-warning=ExperimentalWarning"],
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	child.stderr?.on("data", (chunk: Buffer | string) => {
		stderr += chunk.toString();
	});
	const handle: OpenStoreChildHandle = { child, stderr: () => stderr };
	openStoreChildren.add(handle);
	child.once("exit", () => openStoreChildren.delete(handle));
	return handle;
}

function sendOpenStoreChildRequest(handle: OpenStoreChildHandle, request: OpenStoreChildRequest): void {
	if (!handle.child.connected) throw new Error("Session store child IPC channel is closed");
	handle.child.send(request);
}

function errorFromOpenStoreChild(response: Extract<OpenStoreChildResponse, { kind: "error" }>): Error {
	return new Error(`${response.code ? `${response.code}: ` : ""}${response.message}`);
}

async function terminateOpenStoreChild(handle: OpenStoreChildHandle): Promise<void> {
	if (handle.child.exitCode !== null || handle.child.signalCode !== null) {
		openStoreChildren.delete(handle);
		return;
	}
	const exited = waitForOpenStoreChildExit(handle, 2_000).catch(() => undefined);
	handle.child.kill("SIGKILL");
	await exited;
	openStoreChildren.delete(handle);
}

async function closeOpenStoreChild(handle: OpenStoreChildHandle): Promise<void> {
	if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
	const responsePromise = waitForOpenStoreChildResponse(handle, ["closed", "error"], "Session store child close");
	const exitPromise = waitForOpenStoreChildExit(handle);
	sendOpenStoreChildRequest(handle, { kind: "close" });
	const response = await responsePromise;
	if (response.kind === "error") throw errorFromOpenStoreChild(response);
	await exitPromise;
}

async function openStoreInIndependentProcesses(
	sessionDirectory: string,
	afterOpening?: () => Promise<void>,
): Promise<SessionStoreInfo[]> {
	const handles: OpenStoreChildHandle[] = [];
	const readyPromises: Promise<OpenStoreChildResponse>[] = [];
	let closedCleanly = false;
	try {
		for (let index = 0; index < OPEN_STORE_CHILD_COUNT; index += 1) {
			const handle = spawnOpenStoreChild();
			handles.push(handle);
			readyPromises.push(waitForOpenStoreChildResponse(handle, ["ready"], "Session store child readiness"));
		}
		await Promise.all(readyPromises);

		const openingPromises = handles.map((handle) =>
			waitForOpenStoreChildResponse(handle, ["opening", "error"], "Session store child open start"),
		);
		const resultPromises = handles.map((handle) =>
			waitForOpenStoreChildResponse(handle, ["opened", "error"], "Session store child open result"),
		);
		for (const handle of handles) {
			sendOpenStoreChildRequest(handle, { kind: "open", sessionDirectory });
		}

		const openingResponses = await Promise.all(openingPromises);
		const openingFailure = openingResponses.find(
			(response): response is Extract<OpenStoreChildResponse, { kind: "error" }> => response.kind === "error",
		);
		if (openingFailure) throw errorFromOpenStoreChild(openingFailure);
		if (afterOpening) await afterOpening();

		const responses = await Promise.all(resultPromises);
		const failure = responses.find(
			(response): response is Extract<OpenStoreChildResponse, { kind: "error" }> => response.kind === "error",
		);
		if (failure) throw errorFromOpenStoreChild(failure);
		const infos = responses.map((response) => {
			if (response.kind !== "opened") throw new Error(`Unexpected child response ${response.kind}`);
			return response.info;
		});
		await Promise.all(handles.map((handle) => closeOpenStoreChild(handle)));
		closedCleanly = true;
		return infos;
	} finally {
		if (!closedCleanly) await Promise.all(handles.map((handle) => terminateOpenStoreChild(handle)));
	}
}

function readStoreSchemaState(databasePath: string): StoreSchemaState {
	const db = new DatabaseSync(databasePath);
	try {
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (typeof version !== "number") throw new Error("SQLite did not return user_version");
		const objectNames = db
			.prepare("SELECT name FROM main.sqlite_schema ORDER BY name")
			.all()
			.map((row) => {
				if (typeof row.name !== "string") throw new Error("SQLite returned an invalid schema object name");
				return row.name;
			});
		return { userVersion: version, objectNames };
	} finally {
		db.close();
	}
}

function seedUnversionedStore(sessionDirectory: string, sql: string): string {
	mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 });
	const databasePath = join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME);
	const db = new DatabaseSync(databasePath);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
	return databasePath;
}

function assertConcurrentStoreInfos(infos: readonly SessionStoreInfo[], sessionDirectory: string): string {
	expect(infos).toHaveLength(OPEN_STORE_CHILD_COUNT);
	expect(new Set(infos.map((info) => info.storeId)).size).toBe(1);
	expect(new Set(infos.map((info) => info.databasePath))).toEqual(
		new Set([join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME)]),
	);
	return infos[0]!.storeId;
}

afterEach(async () => {
	await Promise.all([...openStoreChildren].map((handle) => terminateOpenStoreChild(handle)));
	await Promise.all(leases.splice(0).map((lease) => lease.release()));
	await Promise.all(clients.splice(0).map((client) => client.close()));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("SQLite session store", () => {
	it("initializes and reopens a versioned store with required SQLite settings", async () => {
		const sessionDirectory = makeSessionDirectory();
		const client = await openStore(sessionDirectory);

		expect(client.info).toMatchObject({
			databasePath: join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME),
			schemaVersion: SESSION_STORE_SCHEMA_VERSION,
			journalMode: "wal",
			foreignKeys: true,
			trustedSchema: false,
			busyTimeoutMs: SESSION_STORE_BUSY_TIMEOUT_MS,
		});
		expect(client.info.storeId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
		expect(existsSync(client.info.databasePath)).toBe(true);
		const schemaObjects = readStoreSchemaState(client.info.databasePath).objectNames;
		expect(schemaObjects).not.toContain("labels");
		expect(schemaObjects).not.toContain("labels_label_idx");
		expect(schemaObjects).not.toContain("subagent_spawns");
		expect(schemaObjects).not.toContain("subagent_spawns_child_idx");
		expect(schemaObjects).toContain("sessions_visible_updated_idx");
		expect(schemaObjects).not.toContain("sessions_cwd_visible_updated_idx");
		expect(schemaObjects).not.toContain("sessions_parent_idx");
		const storeId = client.info.storeId;

		await client.close();
		clients.splice(clients.indexOf(client), 1);
		const reopened = await openStore(sessionDirectory);
		expect(reopened.info.storeId).toBe(storeId);
		expect(reopened.info.schemaVersion).toBe(SESSION_STORE_SCHEMA_VERSION);
		expect(await reopened.listSessionSummaries({ includeHidden: true })).toEqual([]);
	});

	it("initializes one missing database across independent processes", async () => {
		const sessionDirectory = makeSessionDirectory();
		mkdirSync(sessionDirectory, { mode: 0o700 });
		const infos = await openStoreInIndependentProcesses(sessionDirectory);
		const storeId = assertConcurrentStoreInfos(infos, sessionDirectory);

		const reopened = await openStore(sessionDirectory);
		expect(reopened.info.storeId).toBe(storeId);
	}, 30_000);

	it("serializes first schema initialization across independent processes", async () => {
		const sessionDirectory = makeSessionDirectory();
		const databasePath = seedUnversionedStore(sessionDirectory, "");
		const gate = new DatabaseSync(databasePath, { timeout: SESSION_STORE_BUSY_TIMEOUT_MS });
		let infos: SessionStoreInfo[];
		try {
			gate.exec(`PRAGMA busy_timeout = ${SESSION_STORE_BUSY_TIMEOUT_MS}`);
			const journalMode = gate.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
			expect(journalMode).toBe("wal");
			gate.exec("BEGIN IMMEDIATE");
			infos = await openStoreInIndependentProcesses(sessionDirectory, async () => {
				await delay(750);
				gate.exec("COMMIT");
			});
		} finally {
			if (gate.isTransaction) gate.exec("ROLLBACK");
			gate.close();
		}
		const storeId = assertConcurrentStoreInfos(infos, sessionDirectory);

		const reopened = await openStore(sessionDirectory);
		expect(reopened.info.storeId).toBe(storeId);
	}, 30_000);

	// Regression: store hardening opened and closed -shm, which releases every
	// POSIX record lock the process holds on it. Another process opening the
	// store then reinitialized the WAL index under the live reader, which died
	// with SIGBUS in walFindFrame or read a malformed snapshot. Windows locks are
	// per handle, so the hazard is POSIX-only.
	it.skipIf(process.platform === "win32")(
		"keeps a live store's WAL index while other processes open the same store",
		async () => {
			const sessionDirectory = makeSessionDirectory();
			const databasePath = join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME);
			const holder = spawnOpenStoreChild();
			await waitForOpenStoreChildResponse(holder, ["ready"], "Session store holder readiness");
			const opened = waitForOpenStoreChildResponse(holder, ["opened", "error"], "Session store holder open");
			sendOpenStoreChildRequest(holder, { kind: "open", sessionDirectory });
			const openResponse = await opened;
			if (openResponse.kind === "error") throw errorFromOpenStoreChild(openResponse);

			// Commit through a short-lived client: the live holder prevents the
			// close-time checkpoint, so the holder's reads must consult WAL frames.
			const writer = await openStore(sessionDirectory);
			await writer.createHiddenSession(createInput());
			const texts = Array.from({ length: 200 }, (_, index) => `message ${index} ${"x".repeat(1_000)}`);
			const commit = await writer.applyTransaction(
				transaction("session-1", 0, "commit-1", searchablePayload(texts)),
			);
			expect(commit.status).toBe("committed");
			await writer.close();
			clients.splice(clients.indexOf(writer), 1);
			expect(existsSync(`${databasePath}-wal`)).toBe(true);

			expect(foreignOpenPreservesWalIndex(databasePath)).toBe(true);

			const loaded = waitForOpenStoreChildResponse(holder, ["loaded", "error"], "Session store holder reads");
			let loadSettled = false;
			void loaded.then(
				() => {
					loadSettled = true;
				},
				() => {
					loadSettled = true;
				},
			);
			sendOpenStoreChildRequest(holder, {
				kind: "load",
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				durationMs: 1_500,
			});
			let foreignOpens = 0;
			while (!loadSettled) {
				const foreign = new DatabaseSync(databasePath, { timeout: SESSION_STORE_BUSY_TIMEOUT_MS });
				try {
					expect(foreign.prepare("SELECT count(*) AS n FROM entries").get()).toEqual({ n: texts.length });
				} finally {
					foreign.close();
				}
				foreignOpens += 1;
				await delay(0);
			}
			const loadResponse = await loaded;
			if (loadResponse.kind === "error") throw errorFromOpenStoreChild(loadResponse);
			expect(loadResponse).toMatchObject({ kind: "loaded", entries: texts.length });
			if (loadResponse.kind === "loaded") expect(loadResponse.reads).toBeGreaterThan(0);
			expect(foreignOpens).toBeGreaterThan(0);
			expect(foreignOpenPreservesWalIndex(databasePath)).toBe(true);
			await closeOpenStoreChild(holder);
		},
		30_000,
	);

	it("reports a write blocked past the busy timeout as retryable store_busy", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const write = transaction("session-1", 0, "commit-1", namedPayload("blocked"));
		const blocker = new DatabaseSync(client.info.databasePath, { timeout: 0 });
		try {
			blocker.exec("BEGIN IMMEDIATE");
			await expect(client.applyTransaction(write)).rejects.toMatchObject({ code: "store_busy" });
		} finally {
			if (blocker.isTransaction) blocker.exec("ROLLBACK");
			blocker.close();
		}
		expect((await client.applyTransaction(write)).status).toBe("committed");
	}, 30_000);

	// Regression #712: an opener queued behind another opener's upgrade failed with store_busy.
	it("keeps opening a store whose write lock outlasts the busy timeout", async () => {
		const sessionDirectory = makeSessionDirectory();
		const first = await openStore(sessionDirectory);
		const blocker = new DatabaseSync(first.info.databasePath, { timeout: 0 });
		try {
			blocker.exec("BEGIN IMMEDIATE");
			const opening = SQLiteSessionStoreClient.open(sessionDirectory);
			await delay(SESSION_STORE_BUSY_TIMEOUT_MS + 1_000);
			blocker.exec("ROLLBACK");
			const opened = await opening;
			clients.push(opened);
			expect(opened.info.storeId).toBe(first.info.storeId);
		} finally {
			if (blocker.isTransaction) blocker.exec("ROLLBACK");
			blocker.close();
		}
	}, 30_000);

	it("starts a store worker when the daemon process has V8 optimization arguments", async () => {
		const daemonFlag = "--optimize-for-size";
		process.execArgv.push(daemonFlag);
		try {
			const client = await openStore();
			expect(await client.listSessionSummaries({ includeHidden: true })).toEqual([]);
		} finally {
			const addedFlagIndex = process.execArgv.lastIndexOf(daemonFlag);
			if (addedFlagIndex >= 0) process.execArgv.splice(addedFlagIndex, 1);
		}
	});

	it("shares concurrent leases until the idempotent final release and supports fresh reacquisition", async () => {
		const sessionDirectory = makeSessionDirectory();
		const [first, same] = await Promise.all([
			acquireStore(sessionDirectory),
			acquireStore(resolve(sessionDirectory, ".")),
		]);
		expect(same.client).toBe(first.client);
		const close = vi.spyOn(first.client, "close");
		const storeId = first.client.info.storeId;

		await first.release();
		await first.release();
		expect(close).not.toHaveBeenCalled();
		expect(await same.client.listSessionSummaries({ includeHidden: true })).toEqual([]);

		await same.release();
		expect(close).toHaveBeenCalledOnce();
		const replacement = await acquireStore(sessionDirectory);
		expect(replacement.client).not.toBe(first.client);
		expect(replacement.client.info.storeId).toBe(storeId);
	});

	it("isolates failed initialization from a later lease generation", async () => {
		const sessionDirectory = makeSessionDirectory();
		writeFileSync(sessionDirectory, "not a directory", { mode: 0o600 });
		await expect(acquireSharedSQLiteSessionStore(sessionDirectory)).rejects.toBeInstanceOf(Error);
		rmSync(sessionDirectory);

		const replacement = await acquireStore(sessionDirectory);
		expect(replacement.client.info.databasePath).toBe(
			realpathSync(join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME)),
		);
	});

	it("replaces a failed pooled client without letting its release close the new generation", async () => {
		const sessionDirectory = makeSessionDirectory();
		const failed = await acquireStore(sessionDirectory);
		const worker = (failed.client as unknown as { worker: { terminate(): Promise<number> } }).worker;
		await worker.terminate();
		await vi.waitFor(async () => {
			await expect(failed.client.listSessionSummaries()).rejects.toMatchObject({ code: "closed" });
		});

		const replacement = await acquireStore(sessionDirectory);
		expect(replacement.client).not.toBe(failed.client);
		await failed.release();
		expect(await replacement.client.listSessionSummaries({ includeHidden: true })).toEqual([]);
	});

	it("rejects a worker response that is not canonical JSON", async () => {
		const client = await openStore();
		const { worker } = client as unknown as { worker: Worker };
		let resultJson = "null";
		const postMessage = vi.spyOn(worker, "postMessage").mockImplementation((request: { requestId: number }) => {
			worker.emit("message", { requestId: request.requestId, ok: true, resultJson });
		});
		try {
			expect(await client.findSessionSummaryById("missing")).toBeNull();
			resultJson = " null";
			await expect(client.findSessionSummaryById("missing")).rejects.toMatchObject({ code: "invalid_response" });
		} finally {
			postMessage.mockRestore();
		}
	});

	it("permits immediate directory deletion after the final release", async () => {
		const sessionDirectory = makeSessionDirectory();
		const root = roots.at(-1)!;
		const lease = await acquireStore(sessionDirectory);
		await lease.release();

		rmSync(root, { recursive: true });
		roots.splice(roots.indexOf(root), 1);
		expect(existsSync(root)).toBe(false);
	});

	it("creates hidden sessions and loads indexed transaction state", async () => {
		const client = await openStore();
		const hidden = await client.createHiddenSession(createInput());
		expect(hidden).toMatchObject({
			id: "session-1",
			parentStoreId: null,
			visible: false,
			lastOrdinal: 0,
			startingGitContextRecorded: false,
			startingGitContext: null,
		});
		expect(await client.listSessionSummaries()).toEqual([]);
		expect((await client.listSessionSummaries({ includeHidden: true })).map((session) => session.id)).toEqual([
			"session-1",
		]);

		const clientInput = { message: "hello sqlite", images: [] };
		const semanticDigest = createClientInputSemanticDigest("prompt", clientInput);
		const payload: SessionStoreTransactionPayload = {
			session: {
				updatedAt: UPDATED_AT,
				startingGitContextRecorded: true,
				startingGitContext: null,
				name: "Foundation",
				visible: true,
				leafId: "label-1",
				messageCount: 1,
				firstMessage: "hello sqlite",
			},
			entries: [
				entryWrite({
					type: "client_input_receipt",
					id: "receipt-1",
					parentId: null,
					timestamp: CREATED_AT,
					ordinal: 1,
					clientMessageId: "client-1",
					command: "prompt",
					semanticDigest,
					input: clientInput,
				}),
				entryWrite({
					type: "client_input_state",
					id: "state-1",
					parentId: null,
					timestamp: CREATED_AT,
					ordinal: 2,
					receiptId: "receipt-1",
					clientMessageId: "client-1",
					state: "started",
				}),
				entryWrite({
					type: "message",
					id: "message-1",
					parentId: null,
					timestamp: UPDATED_AT,
					ordinal: 3,
					message: {
						role: "user",
						content: "hello sqlite",
						timestamp: Date.parse(UPDATED_AT),
					},
					clientMessageId: "client-1",
				}),
				entryWrite({
					type: "session_start_git_context",
					id: "git-context-1",
					parentId: "message-1",
					timestamp: UPDATED_AT,
					ordinal: 4,
					gitContext: null,
				}),
				entryWrite({
					type: "session_info",
					id: "session-info-1",
					parentId: "message-1",
					timestamp: UPDATED_AT,
					ordinal: 5,
					name: "Foundation",
				}),
				entryWrite({
					type: "label",
					id: "label-1",
					parentId: "session-info-1",
					timestamp: UPDATED_AT,
					ordinal: 6,
					targetId: "message-1",
					label: "start",
				}),
				entryWrite({
					type: "work_started",
					id: "spawn-1",
					parentId: "label-1",
					timestamp: UPDATED_AT,
					ordinal: 7,
					workId: "subagent-1",
					kind: "subagent",
					title: "general-purpose",
					input: { agent: "general-purpose" },
					cancellable: true,
					delivery: "none",
					resume: true,
					state: "running",
					toolCallId: "tool-1",
					child: {
						conversation: "child-1",
						ref: {
							sessionDirectory: "/sessions/child",
							storeId: "child-store-1",
							sessionId: "child-1",
							sessionGeneration: "child-generation-1",
						},
					},
				}),
			],
			clientInputs: [
				{
					clientMessageId: "client-1",
					receiptEntryId: "receipt-1",
					command: "prompt",
					origin: null,
					semanticDigest,
					input: clientInput,
					queuedEntryId: null,
					queuedInput: null,
					state: "completed",
					error: null,
					canonicalEntryId: "message-1",
				},
			],
			searchChunks: [{ chunkIndex: 0, entryId: "message-1", text: "hello sqlite" }],
		};
		const result = await client.applyTransaction(transaction("session-1", 0, "commit-1", payload));
		expect(result.status).toBe("committed");

		const listed = await client.listSessionSummaries();
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			id: "session-1",
			name: "Foundation",
			lastOrdinal: 7,
			messageCount: 1,
			startingGitContextRecorded: true,
			startingGitContext: null,
		});
		expect(listed[0]).not.toHaveProperty("allMessagesText");
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toEqual(listed[0]);

		const snapshot = await client.loadSession("session-1", generationFor("session-1"));
		expect(snapshot?.entries.map((entry) => [entry.id, entry.ordinal])).toEqual([
			["receipt-1", 1],
			["state-1", 2],
			["message-1", 3],
			["git-context-1", 4],
			["session-info-1", 5],
			["label-1", 6],
			["spawn-1", 7],
		]);
		expect(snapshot?.entries[2]?.payload).toEqual({
			type: "message",
			id: "message-1",
			parentId: null,
			timestamp: UPDATED_AT,
			ordinal: 3,
			message: {
				role: "user",
				content: "hello sqlite",
				timestamp: Date.parse(UPDATED_AT),
			},
			clientMessageId: "client-1",
		});
		expect(snapshot?.entries[5]?.payload).toMatchObject({ targetId: "message-1", label: "start" });
		expect(snapshot?.clientInputs[0]).toMatchObject({ clientMessageId: "client-1", state: "completed" });
		expect(snapshot?.entries[6]?.payload).toMatchObject({
			workId: "subagent-1",
			child: { conversation: "child-1", ref: { storeId: "child-store-1" } },
		});
		expect(snapshot?.searchChunks).toEqual([{ chunkIndex: 0, entryId: "message-1", text: "hello sqlite" }]);
	});

	it("selects visible and nonterminal-input continuation candidates by their latest relevant activity", async () => {
		const client = await openStore();
		await addContinuationSession(client, {
			id: "visible-old",
			updatedAt: "2026-08-31T12:02:00.000Z",
			visible: true,
		});
		await addContinuationSession(client, {
			id: "hidden-unrelated",
			updatedAt: "2026-08-31T12:59:00.000Z",
		});
		await addContinuationSession(client, {
			id: "terminal-completed",
			updatedAt: CREATED_AT,
			input: {
				state: "completed",
				receiptAt: "2026-08-31T12:01:00.000Z",
				stateAt: "2026-08-31T12:58:00.000Z",
			},
		});
		await addContinuationSession(client, {
			id: "terminal-failed",
			updatedAt: CREATED_AT,
			input: {
				state: "failed",
				receiptAt: "2026-08-31T12:01:00.000Z",
				stateAt: "2026-08-31T12:57:00.000Z",
			},
		});

		expect((await client.listSessionSummaries()).map((session) => session.id)).toEqual(["visible-old"]);
		expect((await client.findContinuationSession())?.id).toBe("visible-old");

		await addContinuationSession(client, {
			id: "pending-accepted",
			updatedAt: CREATED_AT,
			input: { state: "accepted", receiptAt: "2026-08-31T12:03:00.000Z" },
		});
		expect((await client.findContinuationSession())?.id).toBe("pending-accepted");

		await addContinuationSession(client, {
			id: "pending-queued",
			updatedAt: CREATED_AT,
			input: {
				state: "accepted",
				receiptAt: "2026-08-31T12:01:00.000Z",
				queuedAt: "2026-08-31T12:04:00.000Z",
			},
		});
		expect((await client.findContinuationSession())?.id).toBe("pending-queued");

		await addContinuationSession(client, {
			id: "pending-started",
			updatedAt: CREATED_AT,
			input: {
				state: "started",
				receiptAt: "2026-08-31T12:01:00.000Z",
				stateAt: "2026-08-31T12:05:00.000Z",
			},
		});
		expect((await client.findContinuationSession())?.id).toBe("pending-started");

		await addContinuationSession(client, {
			id: "visible-new",
			updatedAt: "2026-08-31T12:06:00.000Z",
			visible: true,
		});
		expect((await client.findContinuationSession())?.id).toBe("visible-new");

		for (const id of ["pending-tie-z", "pending-tie-a"]) {
			await addContinuationSession(client, {
				id,
				updatedAt: CREATED_AT,
				input: { state: "accepted", receiptAt: "2026-08-31T12:07:00.000Z" },
			});
		}
		expect((await client.findContinuationSession())?.id).toBe("pending-tie-a");
		expect((await client.listSessionSummaries()).map((session) => session.id)).toEqual([
			"visible-new",
			"visible-old",
		]);
	});

	it("rejects write-time foreign-key violations and rolls back the transaction", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const payload: SessionStoreTransactionPayload = {
			...emptyPayload(),
			entries: [userMessageEntry("orphan-child", 1, UPDATED_AT, "orphan", "missing-parent")],
		};

		await expect(
			client.applyTransaction(transaction("session-1", 0, "invalid-parent", payload)),
		).rejects.toMatchObject({ code: "constraint_failed" });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toMatchObject({
			lastOrdinal: 0,
			leafId: null,
		});
		expect((await client.loadSession("session-1", generationFor("session-1")))?.entries).toEqual([]);
		expect(await client.verifyForeignKeys()).toEqual({ status: "valid" });
	});

	it("rejects forward parent references before mutating SQLite", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const payload: SessionStoreTransactionPayload = {
			...emptyPayload(),
			entries: [
				userMessageEntry("child", 1, UPDATED_AT, "child", "future-parent"),
				userMessageEntry("future-parent", 2, UPDATED_AT, "parent"),
			],
		};

		await expect(
			client.applyTransaction(transaction("session-1", 0, "forward-parent", payload)),
		).rejects.toMatchObject({ code: "constraint_failed" });
		expect((await client.loadSession("session-1", generationFor("session-1")))?.entries).toEqual([]);
	});

	it("rejects invalid client-input histories before mutating SQLite", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const input = { message: "retry", images: [] };
		const semanticDigest = createClientInputSemanticDigest("steer", input);
		const receipt = entryWrite({
			type: "client_input_receipt",
			id: "receipt",
			parentId: null,
			timestamp: CREATED_AT,
			ordinal: 1,
			clientMessageId: "client-retry",
			command: "steer",
			semanticDigest,
			input,
		});
		const acceptedProjection = {
			clientMessageId: "client-retry",
			receiptEntryId: "receipt",
			command: "steer" as const,
			origin: null,
			semanticDigest,
			input,
			queuedEntryId: null,
			queuedInput: null,
			state: "accepted" as const,
			error: null,
			canonicalEntryId: null,
		};
		const firstPayload = {
			...emptyPayload(),
			entries: [receipt],
			clientInputs: [acceptedProjection],
		};
		expect(await client.applyTransaction(transaction("session-1", 0, "client-receipt", firstPayload))).toMatchObject({
			status: "committed",
		});

		const invalidTransition = {
			...emptyPayload(),
			entries: [
				entryWrite({
					type: "client_input_state",
					id: "invalid-rollback",
					parentId: null,
					timestamp: UPDATED_AT,
					ordinal: 2,
					receiptId: "receipt",
					clientMessageId: "client-retry",
					state: "accepted",
				}),
			],
			clientInputs: [acceptedProjection],
		};
		await expect(
			client.applyTransaction(transaction("session-1", 1, "invalid-client-transition", invalidTransition)),
		).rejects.toMatchObject({ code: "constraint_failed" });
		const snapshot = await client.loadSession("session-1", generationFor("session-1"));
		expect(snapshot?.session.lastOrdinal).toBe(1);
		expect(snapshot?.entries.map((entry) => entry.id)).toEqual(["receipt"]);
	});

	it("rejects client-input projection writes without canonical entries", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const input = { message: "orphan", images: [] };
		const payload = {
			...namedPayload("orphan"),
			clientInputs: [
				{
					clientMessageId: "client-orphan",
					receiptEntryId: "missing-receipt",
					command: "steer" as const,
					origin: null,
					semanticDigest: createClientInputSemanticDigest("steer", input),
					input,
					queuedEntryId: null,
					queuedInput: null,
					state: "accepted" as const,
					error: null,
					canonicalEntryId: null,
				},
			],
		};

		await expect(
			client.applyTransaction(transaction("session-1", 0, "orphan-client-projection", payload)),
		).rejects.toMatchObject({ code: "constraint_failed" });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toMatchObject({
			lastOrdinal: 0,
		});
	});

	it("persists cross-store parent identity", async () => {
		const client = await openStore();
		const child = await client.createHiddenSession({
			...createInput("child-session"),
			parentSessionDirectory: "/other/sessions",
			parentStoreId: client.info.storeId,
			parentSessionId: "parent-session",
			parentSessionGeneration: "parent-generation",
			origin: "subagent",
		});
		expect(child).toMatchObject({
			parentSessionDirectory: "/other/sessions",
			parentStoreId: client.info.storeId,
			parentSessionId: "parent-session",
			parentSessionGeneration: "parent-generation",
			origin: "subagent",
		});
	});

	it("searches extracted chunks with token, phrase, regex, and fuzzy matching", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput("matching"));
		await client.createHiddenSession(createInput("other"));
		const matchingPayload = searchablePayload(["hello", "sqlite"], { name: "Matching session" });
		const otherPayload = searchablePayload(["unrelated content"], { name: "Other session" });
		await client.applyTransaction(transaction("matching", 0, "commit-matching", matchingPayload));
		await client.applyTransaction(transaction("other", 0, "commit-other", otherPayload));

		const ids = async (query: string): Promise<string[]> =>
			(await client.searchSessionSummaries(query)).map(({ summary }) => summary.id);
		expect(await ids('"hello sqlite"')).toEqual(["matching"]);
		expect(await ids("hellosqlite")).toEqual(["matching"]);
		expect(await ids("re:hello\\s+sqlite")).toEqual(["matching"]);
		expect(await ids("hello absent")).toEqual([]);
		expect(await ids("re:[")).toEqual([]);
	});

	it("matches generated deep-search queries with the established matcher and ranking", async () => {
		const client = await openStore();
		const documents = [
			{ id: "alpha", name: "First", chunks: ["hello", "sqlite world"], updatedAt: "2026-08-31T12:01:00.000Z" },
			{ id: "beta", name: "Second", chunks: ["fuzzy matching", "node cve"], updatedAt: "2026-08-31T12:02:00.000Z" },
			{ id: "gamma", name: undefined, chunks: ["HELLO", "other text"], updatedAt: "2026-08-31T12:03:00.000Z" },
		];
		for (const document of documents) {
			await client.createHiddenSession(createInput(document.id));
			const payload = searchablePayload(document.chunks, {
				updatedAt: document.updatedAt,
				...(document.name === undefined ? {} : { name: document.name }),
			});
			await client.applyTransaction(transaction(document.id, 0, `commit-${document.id}`, payload));
		}
		const sessions: SessionInfo[] = documents.map((document) => ({
			ref: {
				sessionDirectory: "/sessions",
				storeId: "store",
				sessionId: document.id,
				sessionGeneration: generationFor(document.id),
			},
			id: document.id,
			cwd: "/workspace/project",
			...(document.name === undefined ? {} : { name: document.name }),
			created: new Date(CREATED_AT),
			modified: new Date(document.updatedAt),
			messageCount: 0,
			firstMessage: document.chunks.join(" "),
		}));
		const queryCharacters = fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789 "[]()+*?.^-$\\'.split(""));
		const query = fc.oneof(
			fc.array(queryCharacters, { maxLength: 24 }).map((characters) => characters.join("")),
			fc.array(queryCharacters, { maxLength: 18 }).map((characters) => `re:${characters.join("")}`),
			fc.constantFrom('"hello sqlite"', "hellosqlite", "node cve", "re:hello\\s+sqlite", '"node cve"'),
		);

		await fc.assert(
			fc.asyncProperty(query, async (value) => {
				const parsed = parseSearchQuery(value);
				const expected = sessions
					.map((session) => ({ session, match: matchSession(session, parsed) }))
					.filter(({ match }) => match.matches)
					.sort((left, right) =>
						left.match.score !== right.match.score
							? left.match.score - right.match.score
							: right.session.modified.getTime() - left.session.modified.getTime(),
					);
				const actual = await client.searchSessionSummaries(value);
				expect(actual.map(({ summary, score }) => ({ id: summary.id, score }))).toEqual(
					expected.map(({ session, match }) => ({ id: session.id, score: match.score })),
				);
			}),
			{ seed: 329_004, numRuns: 50 },
		);
	});

	it("ranks deep-text matches by score and modified-date ties", async () => {
		const client = await openStore();
		const addMatch = async (id: string, updatedAt: string, text: string): Promise<void> => {
			await client.createHiddenSession(createInput(id));
			const payload = searchablePayload([text], { updatedAt });
			await client.applyTransaction(transaction(id, 0, `commit-${id}`, payload));
		};

		await addMatch("rank-old", "2026-08-31T12:02:00.000Z", "rankneedle tail");
		await addMatch("rank-new", "2026-08-31T12:04:00.000Z", "xxxx rankneedle");
		await addMatch("tie-old", "2026-08-31T12:03:00.000Z", "tieneedle");
		await addMatch("tie-new", "2026-08-31T12:05:00.000Z", "tieneedle");

		const ranked = await client.searchSessionSummaries('"rankneedle"');
		expect(ranked.map(({ summary }) => summary.id)).toEqual(["rank-old", "rank-new"]);
		expect(ranked[0]!.score).toBeLessThan(ranked[1]!.score);
		expect(ranked.every(({ score }) => Number.isFinite(score))).toBe(true);

		const tied = await client.searchSessionSummaries('"tieneedle"');
		expect(tied.map(({ summary }) => summary.id)).toEqual(["tie-new", "tie-old"]);
		expect(tied[0]!.score).toBe(tied[1]!.score);
	});

	it("rejects stale ordinals without changing session state", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const firstPayload = namedPayload("winner");
		await client.applyTransaction(transaction("session-1", 0, "commit-winner", firstPayload));

		const stalePayload = namedPayload("stale");
		const conflict = await client.applyTransaction(transaction("session-1", 0, "commit-stale", stalePayload));
		expect(conflict).toEqual({ status: "conflict", actualOrdinal: 1 });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toMatchObject({
			lastOrdinal: 1,
			name: "winner",
		});
	});

	it("rejects transactions that append no entries", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		await expect(
			client.applyTransaction(transaction("session-1", 0, "commit-empty", emptyPayload({ name: "empty" }))),
		).rejects.toMatchObject({ code: "invalid_request" });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toMatchObject({
			lastOrdinal: 0,
			name: null,
		});
	});

	it("isolates stale operations after deleting and recreating a session id", async () => {
		const sessionDirectory = makeSessionDirectory();
		const staleClient = await openStore(sessionDirectory);
		const replacingClient = await openStore(sessionDirectory);
		const sessionId = "reused-session";
		const staleGeneration = generationFor(sessionId);
		const replacementGeneration = "generation:reused-session:2";

		await staleClient.createHiddenSession(createInput(sessionId, staleGeneration));
		const staleRequest = transaction(sessionId, 0, "old-commit", namedPayload("old"));
		expect((await staleClient.applyTransaction(staleRequest)).status).toBe("committed");
		expect(
			await replacingClient.deleteSession({
				sessionId,
				sessionGeneration: staleGeneration,
				expectedOrdinal: 1,
			}),
		).toEqual({ status: "deleted" });
		await replacingClient.createHiddenSession(createInput(sessionId, replacementGeneration));

		expect(await staleClient.findSessionSummary(sessionId, staleGeneration)).toBeNull();
		expect(await staleClient.loadSession(sessionId, staleGeneration)).toBeNull();
		await expect(staleClient.applyTransaction(staleRequest)).rejects.toMatchObject({ code: "session_not_found" });
		expect(
			await staleClient.reconcileCommit({
				sessionId,
				sessionGeneration: staleGeneration,
				commitId: staleRequest.commitId,
				digest: staleRequest.digest,
			}),
		).toEqual({ status: "not_found" });
		expect(
			await staleClient.deleteSession({
				sessionId,
				sessionGeneration: staleGeneration,
				expectedOrdinal: 1,
			}),
		).toEqual({ status: "not_found" });
		expect(await replacingClient.findSessionSummary(sessionId, replacementGeneration)).toMatchObject({
			sessionGeneration: replacementGeneration,
			lastOrdinal: 0,
		});
	});

	it("returns a conflict instead of deleting a log past the expected ordinal", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		await client.applyTransaction(transaction("session-1", 0, "commit-before-delete", namedPayload("kept")));

		expect(
			await client.deleteSession({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				expectedOrdinal: 0,
			}),
		).toEqual({ status: "conflict", actualOrdinal: 1 });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toMatchObject({
			lastOrdinal: 1,
		});
	});

	it("loads every projection from one coherent snapshot during concurrent commits", async () => {
		const sessionDirectory = makeSessionDirectory();
		const reader = await openStore(sessionDirectory);
		const writer = await openStore(sessionDirectory);
		const sessionId = "snapshot-session";
		const sessionGeneration = generationFor(sessionId);
		await writer.createHiddenSession(createInput(sessionId));

		let writerFinished = false;
		const writeTransactions = (async () => {
			try {
				for (let ordinal = 0; ordinal < 40; ordinal += 1) {
					const entryId = `entry-${ordinal + 1}`;
					const payload: SessionStoreTransactionPayload = {
						...emptyPayload({
							updatedAt: UPDATED_AT,
							visible: true,
							leafId: entryId,
							messageCount: ordinal + 1,
							firstMessage: "entry-1",
						}),
						entries: [userMessageEntry(entryId, ordinal + 1, UPDATED_AT, entryId)],
						searchChunks: [{ chunkIndex: ordinal, entryId, text: entryId }],
					};
					const result = await writer.applyTransaction(
						transaction(sessionId, ordinal, `snapshot-commit-${ordinal + 1}`, payload),
					);
					expect(result.status).toBe("committed");
				}
			} finally {
				writerFinished = true;
			}
		})();
		const readSnapshots = (async () => {
			do {
				const snapshot = await reader.loadSession(sessionId, sessionGeneration);
				expect(snapshot).not.toBeNull();
				if (!snapshot) continue;
				expect(snapshot.entries).toHaveLength(snapshot.session.lastOrdinal);
				expect(snapshot.searchChunks).toHaveLength(snapshot.session.lastOrdinal);
				expect(snapshot.session.messageCount).toBe(snapshot.session.lastOrdinal);
			} while (!writerFinished);
		})();
		await Promise.all([writeTransactions, readSnapshots]);
	});

	it("pages committed entries strictly after an ordinal cursor", async () => {
		const sessionDirectory = makeSessionDirectory();
		const client = await openStore(sessionDirectory);
		const sessionId = "paged-session";
		const sessionGeneration = generationFor(sessionId);
		await client.createHiddenSession(createInput(sessionId));
		for (let ordinal = 0; ordinal < 9; ordinal += 1) {
			const entryId = `entry-${ordinal + 1}`;
			const payload: SessionStoreTransactionPayload = {
				...emptyPayload({
					updatedAt: UPDATED_AT,
					visible: true,
					leafId: entryId,
					messageCount: ordinal + 1,
					firstMessage: "entry-1",
				}),
				entries: [userMessageEntry(entryId, ordinal + 1, UPDATED_AT, entryId)],
				searchChunks: [{ chunkIndex: ordinal, entryId, text: entryId }],
			};
			expect(
				(await client.applyTransaction(transaction(sessionId, ordinal, `page-commit-${ordinal + 1}`, payload)))
					.status,
			).toBe("committed");
		}
		const snapshot = await client.loadSession(sessionId, sessionGeneration);
		const all = await client.readEntries({
			sessionId,
			sessionGeneration,
			afterOrdinal: 0,
			limit: SESSION_STORE_READ_ENTRIES_MAX,
		});
		expect(all).toEqual({ entries: snapshot?.entries, lastOrdinal: 9 });

		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 0, max: 11 }), fc.integer({ min: 1, max: 11 }), async (after, limit) => {
				const page = await client.readEntries({ sessionId, sessionGeneration, afterOrdinal: after, limit });
				expect(page).toEqual({ entries: all?.entries.slice(after, after + limit), lastOrdinal: 9 });
			}),
			{ seed: 585_001, numRuns: 40 },
		);
		const cursorPages: string[][] = [];
		for (let cursor = 0; ; ) {
			const page = await client.readEntries({ sessionId, afterOrdinal: cursor, limit: 4 });
			if (!page || page.entries.length === 0) break;
			cursorPages.push(page.entries.map((entry) => entry.id));
			cursor = page.entries.at(-1)!.ordinal;
		}
		expect(cursorPages).toEqual([
			["entry-1", "entry-2", "entry-3", "entry-4"],
			["entry-5", "entry-6", "entry-7", "entry-8"],
			["entry-9"],
		]);

		expect(
			await client.readEntries({ sessionId, sessionGeneration: "generation:stale", afterOrdinal: 0, limit: 1 }),
		).toBeNull();
		expect(await client.readEntries({ sessionId: "missing-session", afterOrdinal: 0, limit: 1 })).toBeNull();
		for (const invalid of [
			{ sessionId, afterOrdinal: 0, limit: 0 },
			{ sessionId, afterOrdinal: 0, limit: SESSION_STORE_READ_ENTRIES_MAX + 1 },
			{ sessionId, afterOrdinal: -1, limit: 1 },
			{ sessionId, afterOrdinal: 0.5, limit: 1 },
		]) {
			await expect(client.readEntries(invalid)).rejects.toMatchObject({ code: "invalid_request" });
		}

		const database = new DatabaseSync(join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME), { readOnly: true });
		try {
			const plan = database
				.prepare(
					"EXPLAIN QUERY PLAN SELECT payload_json FROM entries WHERE session_id = ? AND ordinal > ? ORDER BY ordinal LIMIT ?",
				)
				.all(sessionId, 0, 1)
				.map((row) => String(row.detail));
			expect(plan).toEqual([expect.stringMatching(/USING INDEX \S+ \(session_id=\? AND ordinal>\?\)/)]);
		} finally {
			database.close();
		}
	});

	it("retains durable commit evidence across later appends and reconciles idempotent retries", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const payload = namedPayload("first");
		const request = transaction("session-1", 0, "commit-evidence-a", payload);
		const committed = await client.applyTransaction(request);
		if (committed.status !== "committed") throw new Error("Expected committed transaction");
		expect(committed.evidence).toMatchObject({ beforeOrdinal: 0, afterOrdinal: 1 });
		const laterRequest = transaction("session-1", 1, "commit-evidence-b", {
			...emptyPayload({ name: "later", leafId: "session-info-later" }),
			entries: [
				entryWrite({
					type: "session_info",
					id: "session-info-later",
					parentId: "session-info",
					timestamp: UPDATED_AT,
					ordinal: 2,
					name: "later",
				}),
				entryWrite({
					type: "label",
					id: "label-later",
					parentId: "session-info-later",
					timestamp: UPDATED_AT,
					ordinal: 3,
					targetId: "session-info",
					label: "first",
				}),
			],
		});
		expect(await client.applyTransaction(laterRequest)).toMatchObject({
			status: "committed",
			evidence: { beforeOrdinal: 1, afterOrdinal: 3 },
		});

		const retry = await client.applyTransaction(request);
		expect(retry).toEqual(committed);
		expect(
			await client.reconcileCommit({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				commitId: "commit-evidence-a",
				digest: request.digest,
			}),
		).toEqual({ status: "committed", evidence: committed.evidence });

		const direct = new DatabaseSync(client.info.databasePath);
		try {
			expect(() =>
				direct
					.prepare(
						`INSERT INTO transaction_commits (
							commit_id, session_id, session_generation, digest,
							before_ordinal, after_ordinal, committed_at
						) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						"commit-evidence-duplicate-ordinal",
						"session-1",
						generationFor("session-1"),
						request.digest,
						0,
						1,
						UPDATED_AT,
					),
			).toThrow(/UNIQUE constraint failed/u);
		} finally {
			direct.close();
		}

		const otherDigest = digestSessionStoreTransactionPayload(namedPayload("other"));
		expect(
			await client.reconcileCommit({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				commitId: "commit-evidence-a",
				digest: otherDigest,
			}),
		).toEqual({ status: "mismatch" });
		expect(
			await client.reconcileCommit({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				commitId: "missing",
				digest: request.digest,
			}),
		).toEqual({ status: "not_found" });

		await client.createHiddenSession(createInput("session-2"));
		await expect(
			client.applyTransaction({
				...request,
				sessionId: "session-2",
				sessionGeneration: generationFor("session-2"),
			}),
		).rejects.toMatchObject({ code: "commit_identity_conflict" });
	});

	it("deletes sessions and their transaction evidence", async () => {
		const client = await openStore();
		await client.createHiddenSession(createInput());
		const request = transaction("session-1", 0, "commit-delete", namedPayload("deleted"));
		await client.applyTransaction(request);

		const deleteInput = {
			sessionId: "session-1",
			sessionGeneration: generationFor("session-1"),
			expectedOrdinal: 1,
		};
		expect(await client.deleteSession(deleteInput)).toEqual({ status: "deleted" });
		expect(await client.findSessionSummary("session-1", generationFor("session-1"))).toBeNull();
		expect(await client.loadSession("session-1", generationFor("session-1"))).toBeNull();
		expect(await client.deleteSession(deleteInput)).toEqual({ status: "not_found" });
		expect(
			await client.reconcileCommit({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				commitId: "commit-delete",
				digest: request.digest,
			}),
		).toEqual({ status: "not_found" });
	});

	it.each([
		["a user table", "CREATE TABLE unexpected_table (id INTEGER PRIMARY KEY);"],
		["a view-only schema", "CREATE VIEW unexpected_view AS SELECT 1 AS value;"],
		[
			"residual internal schema state",
			"CREATE TABLE discarded_table (id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE discarded_table;",
		],
	])("rejects an unversioned store with %s without mutating its schema", async (_description, sql) => {
		const sessionDirectory = makeSessionDirectory();
		const databasePath = seedUnversionedStore(sessionDirectory, sql);
		const before = readStoreSchemaState(databasePath);
		expect(before.userVersion).toBe(0);
		expect(before.objectNames.length).toBeGreaterThan(0);

		await expect(SQLiteSessionStoreClient.open(sessionDirectory)).rejects.toMatchObject({
			code: "store_schema_mismatch",
		});

		expect(readStoreSchemaState(databasePath)).toEqual(before);
	});

	it.runIf(process.platform !== "win32")(
		"rejects dangling-symlink and hard-link database paths without replacing their referents",
		async () => {
			const sessionDirectory = makeSessionDirectory();
			mkdirSync(sessionDirectory, { mode: 0o700 });
			const databasePath = join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME);
			symlinkSync("missing.sqlite", databasePath);

			await expect(SQLiteSessionStoreClient.open(sessionDirectory)).rejects.toThrow("non-regular private file");
			expect(lstatSync(databasePath).isSymbolicLink()).toBe(true);

			rmSync(databasePath);
			const referentPath = join(sessionDirectory, "referent.sqlite");
			writeFileSync(referentPath, "unchanged", { mode: 0o600 });
			linkSync(referentPath, databasePath);

			await expect(SQLiteSessionStoreClient.open(sessionDirectory)).rejects.toThrow("multiply-linked private file");
			expect(readFileSync(referentPath, "utf8")).toBe("unchanged");
			expect(statSync(referentPath).nlink).toBe(2);
		},
	);

	it.each([
		[
			"unexpected triggers",
			"CREATE TRIGGER unexpected_session_trigger AFTER UPDATE ON sessions BEGIN SELECT 1; END;",
		],
		["weakened table DDL", "weakened-schema"],
		[
			"a mismatched stored schema digest",
			`UPDATE store_metadata
			SET value_json = '"sha256:0000000000000000000000000000000000000000000000000000000000000000"'
			WHERE key = 'schema_digest';`,
		],
	])("rejects %s", async (_description, mutation) => {
		const sessionDirectory = makeSessionDirectory();
		const client = await openStore(sessionDirectory);
		const databasePath = client.info.databasePath;
		await client.close();
		clients.splice(clients.indexOf(client), 1);
		if (mutation === "weakened-schema") {
			for (const path of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
				rmSync(path, { force: true });
			}
			const weakenedSchema = SESSION_STORE_SCHEMA_SQL.replace(
				"format_version INTEGER NOT NULL CHECK (format_version >= 1)",
				"format_version INTEGER NOT NULL CHECK (format_version >= 0)",
			);
			mutateStoreSchema(databasePath, `${weakenedSchema}\nPRAGMA user_version = ${SESSION_STORE_SCHEMA_VERSION};`);
		} else {
			mutateStoreSchema(databasePath, mutation);
		}

		await expect(SQLiteSessionStoreClient.open(sessionDirectory)).rejects.toMatchObject({
			code: "store_schema_mismatch",
		});
	});

	it.runIf(process.platform !== "win32")("uses owner-only directory and database permissions", async () => {
		const sessionDirectory = makeSessionDirectory();
		mkdirSync(sessionDirectory, { mode: 0o777 });
		chmodSync(sessionDirectory, 0o777);
		const client = await openStore(sessionDirectory);
		await client.close();
		clients.splice(clients.indexOf(client), 1);

		expect(statSync(sessionDirectory).mode & 0o777).toBe(0o700);
		expect(statSync(join(sessionDirectory, SESSION_STORE_DATABASE_FILENAME)).mode & 0o777).toBe(0o600);
	});
});

describe("session cwd index", () => {
	/** A real root holding `repo` (with a subdirectory), a sibling `repo-other`, `elsewhere`, and `alias` -> `repo`. */
	function cwdFixture(): string {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-cwd-index-")));
		roots.push(root);
		for (const directory of ["repo/packages/app", "repo-other", "elsewhere"]) {
			mkdirSync(join(root, directory), { recursive: true });
		}
		symlinkSync(join(root, "repo"), join(root, "alias"), "dir");
		return root;
	}

	async function listedIds(
		client: SQLiteSessionStoreClient,
		options: { cwd?: string; cwdRoots?: readonly string[] },
	): Promise<string[]> {
		return (await client.listSessionSummaries({ includeHidden: true, ...options })).map(({ id }) => id).sort();
	}

	it("indexes each session's real cwd when it is created, so a symlink alias matches the same sessions", async () => {
		const root = cwdFixture();
		const client = await openStore();
		expect(await client.createHiddenSession({ ...createInput("via-alias"), cwd: join(root, "alias") })).toMatchObject(
			{
				cwd: join(root, "alias"),
				cwdKey: join(root, "repo"),
			},
		);
		await client.createHiddenSession({ ...createInput("direct"), cwd: join(root, "repo") });
		await client.createHiddenSession({ ...createInput("sub"), cwd: join(root, "repo", "packages", "app") });

		expect(await listedIds(client, { cwd: join(root, "repo") })).toEqual(["direct", "via-alias"]);
		expect(await listedIds(client, { cwd: join(root, "alias") })).toEqual(["direct", "via-alias"]);
		expect((await client.findSessionSummaryById("sub"))?.cwdKey).toBe(join(root, "repo", "packages", "app"));
	});

	it("lists the sessions in or under cwd roots, never a sibling sharing a root's prefix", async () => {
		const root = cwdFixture();
		const client = await openStore();
		for (const [id, cwd] of [
			["root", join(root, "repo")],
			["sub", join(root, "repo", "packages", "app")],
			["sibling", join(root, "repo-other")],
			["elsewhere", join(root, "elsewhere")],
		] as const) {
			await client.createHiddenSession({ ...createInput(id), cwd });
		}

		expect(await listedIds(client, { cwdRoots: [join(root, "repo")] })).toEqual(["root", "sub"]);
		expect(await listedIds(client, { cwdRoots: [join(root, "alias")] })).toEqual(["root", "sub"]);
		expect(await listedIds(client, { cwdRoots: [join(root, "repo"), join(root, "elsewhere")] })).toEqual([
			"elsewhere",
			"root",
			"sub",
		]);
		expect(await listedIds(client, { cwdRoots: [] })).toEqual([]);
		// Both filters apply.
		expect(await listedIds(client, { cwd: join(root, "repo"), cwdRoots: [join(root, "repo")] })).toEqual(["root"]);
		const searched = await client.searchSessionSummaries("", { includeHidden: true, cwdRoots: [join(root, "repo")] });
		expect(searched.map(({ summary }) => summary.id).sort()).toEqual(["root", "sub"]);
	});

	it("drops a session's index row with the session, so its id can be stored again for another cwd", async () => {
		const root = cwdFixture();
		const client = await openStore();
		await client.createHiddenSession({ ...createInput(), cwd: join(root, "repo") });
		await expect(
			client.createHiddenSession({ ...createInput(), cwd: join(root, "elsewhere") }),
		).rejects.toMatchObject({ code: "session_already_exists" });
		expect(
			await client.deleteSession({
				sessionId: "session-1",
				sessionGeneration: generationFor("session-1"),
				expectedOrdinal: 0,
			}),
		).toEqual({ status: "deleted" });
		expect(await listedIds(client, { cwdRoots: [root] })).toEqual([]);

		await client.createHiddenSession({ ...createInput(), cwd: join(root, "elsewhere") });
		expect(await listedIds(client, { cwd: join(root, "repo") })).toEqual([]);
		expect(await listedIds(client, { cwd: join(root, "elsewhere") })).toEqual(["session-1"]);
		expect(await client.verifyForeignKeys()).toEqual({ status: "valid" });
	});
});
