/**
 * Regression #1592: a conversation whose text held half an emoji could not be
 * opened again. Its entries are stored as JSON, which keeps the half as an
 * escape, but its name, first message, search text and a failed input's error
 * are also stored in text columns, where SQLite turns the half into U+FFFD.
 * Opening derived these texts with the half and refused the conversation.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CommittedSessionEntry,
	SessionManager,
	type SessionReference,
} from "../../../src/core/session-manager.ts";
import {
	SESSION_STORE_DATABASE_FILENAME,
	SESSION_STORE_SCHEMA_VERSION,
} from "../../../src/core/session-store/index.ts";
import { type LogSeed, type SeedLogBuild, seedSession } from "../../utilities/seed-log.ts";

const FIRST = "\ud83d";
const SECOND = "\ude00";
const HALVES = `cut ${FIRST} and ${SECOND} here`;
/** `HALVES` as a text column holds it. */
const REPLACED = "cut \ufffd and \ufffd here";

const roots: string[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.closePersistence();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface ClosedConversation {
	cwd: string;
	ref: SessionReference;
	/** The entries as they were before the conversation closed. */
	written: CommittedSessionEntry[];
}

async function own(manager: Promise<SessionManager>): Promise<SessionManager> {
	const resolved = await manager;
	managers.push(resolved);
	return resolved;
}

/** Every entry of `manager`, the host records of a failed input among them. */
async function entriesOf(manager: SessionManager): Promise<CommittedSessionEntry[]> {
	return (await manager.readEntries(0, 100)).entries;
}

/** Write a conversation to a store of its own, and close it. */
async function closedConversation(build: SeedLogBuild): Promise<ClosedConversation> {
	const root = mkdtempSync(join(tmpdir(), "volt-half-emoji-"));
	roots.push(root);
	const cwd = join(root, "workspace");
	mkdirSync(cwd);
	const manager = await own(SessionManager.create(cwd, join(root, "sessions")));
	await seedSession(manager, build);
	const written = await entriesOf(manager);
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("Expected a persisted conversation");
	await manager.closePersistence();
	return { cwd, ref, written };
}

/** Open `conversation` for writing and to read it, and expect the entries it was closed with. */
async function expectOpens({ ref, written }: ClosedConversation): Promise<void> {
	const opened = await own(SessionManager.open(ref));
	expect(await entriesOf(opened)).toEqual(written);
	await opened.closePersistence();
	expect(await entriesOf(await own(SessionManager.openReadOnly(ref)))).toEqual(written);
}

function withDatabase<T>({ ref }: ClosedConversation, run: (database: DatabaseSync) => T): T {
	const database = new DatabaseSync(join(ref.sessionDirectory, SESSION_STORE_DATABASE_FILENAME));
	try {
		return run(database);
	} finally {
		database.close();
	}
}

/** The texts of `conversation` that have a column of their own. */
function storedTexts(conversation: ClosedConversation) {
	const { sessionId } = conversation.ref;
	return withDatabase(conversation, (database) => ({
		name: database.prepare("SELECT name FROM sessions WHERE id = ?").get(sessionId)?.name,
		firstMessage: database.prepare("SELECT first_message FROM sessions WHERE id = ?").get(sessionId)?.first_message,
		search: database
			.prepare("SELECT text FROM search_chunks WHERE session_id = ? ORDER BY chunk_index")
			.all(sessionId)
			.map((row) => row.text),
		error: database.prepare("SELECT error FROM client_inputs WHERE session_id = ?").get(sessionId)?.error,
	}));
}

function schemaVersion(conversation: ClosedConversation): unknown {
	return withDatabase(conversation, (database) => database.prepare("PRAGMA user_version").get()?.user_version);
}

const failedInput = (seed: LogSeed, message: string, error: string) =>
	seed.clientInput("failed-input", "prompt", { message }, { states: ["failed"], error });

/** `text` in every place that has a column of its own, and in the input that failed. */
const everywhere =
	(text: string): SeedLogBuild =>
	(seed) =>
		failedInput(seed.user(text).assistant(text).customMessage("note", text, true).sessionName(text), text, text);

describe("a conversation with half an emoji in its text", () => {
	const places: Array<{ place: string; build: (seed: LogSeed, text: string) => unknown }> = [
		{ place: "the first user message", build: (seed, text) => seed.user(text) },
		{ place: "a later user message", build: (seed, text) => seed.user("hello").assistant("hi").user(text) },
		{ place: "a reply that is the only message", build: (seed, text) => seed.assistant(text) },
		{ place: "a later reply", build: (seed, text) => seed.user("hello").assistant(text) },
		{
			place: "a shown extension message that is the only message",
			build: (seed, text) => seed.customMessage("note", text, true),
		},
		{
			place: "a later shown extension message",
			build: (seed, text) => seed.user("hello").customMessage("note", text, true),
		},
		{ place: "its name", build: (seed, text) => seed.user("hello").sessionName(text) },
		{ place: "the error of a failed input", build: (seed, text) => failedInput(seed.user("hello"), "again", text) },
	];

	it.each(
		places.flatMap(({ place, build }) => [
			{ place, build, which: "first", half: FIRST },
			{ place, build, which: "second", half: SECOND },
		]),
	)("opens again with the $which half in $place", async ({ build, half }) => {
		const conversation = await closedConversation((seed) => build(seed, `cut ${half} here`));
		// JSON spells the half as an escape, so this finds it only where the entry kept it.
		expect(JSON.stringify(conversation.written)).toContain(JSON.stringify(half).slice(1, -1));

		await expectOpens(conversation);
	});

	it("opens when its columns were written before the fix, without a migration", async () => {
		const conversation = await closedConversation(everywhere(HALVES));
		const { sessionId } = conversation.ref;
		const stored = storedTexts(conversation);

		// The old writer bound the texts with their halves, and SQLite replaced them.
		withDatabase(conversation, (database) => {
			database
				.prepare("UPDATE sessions SET name = ?, first_message = ? WHERE id = ?")
				.run(HALVES, HALVES, sessionId);
			database.prepare("UPDATE search_chunks SET text = ? WHERE session_id = ?").run(HALVES, sessionId);
			database.prepare("UPDATE client_inputs SET error = ? WHERE session_id = ?").run(HALVES, sessionId);
		});
		expect(storedTexts(conversation)).toEqual({
			name: REPLACED,
			firstMessage: REPLACED,
			search: [REPLACED, REPLACED, REPLACED],
			error: REPLACED,
		});
		expect(stored).toEqual(storedTexts(conversation));
		expect(schemaVersion(conversation)).toBe(SESSION_STORE_SCHEMA_VERSION);

		await expectOpens(conversation);
		expect(schemaVersion(conversation)).toBe(SESSION_STORE_SCHEMA_VERSION);
		expect(await SessionManager.list(conversation.cwd, conversation.ref.sessionDirectory)).toMatchObject([
			{ id: sessionId, name: REPLACED, firstMessage: REPLACED },
		]);
	});

	it.each([
		{ column: "name", change: "UPDATE sessions SET name = replace(name, char(65533), '?') WHERE id = ?" },
		{
			column: "first message",
			change: "UPDATE sessions SET first_message = replace(first_message, char(65533), '?') WHERE id = ?",
		},
		{
			column: "search text",
			change: "UPDATE search_chunks SET text = replace(text, char(65533), '?') WHERE session_id = ?",
		},
		{
			column: "input error",
			change: "UPDATE client_inputs SET error = replace(error, char(65533), '?') WHERE session_id = ?",
		},
		{
			// The input is stored as JSON alone, which keeps the half: U+FFFD there is another text.
			column: "input",
			change:
				"UPDATE client_inputs SET input_json = replace(input_json, '\\ud83d', char(65533)) WHERE session_id = ?",
		},
	])("is still refused when its stored $column is not that of its entries", async ({ change }) => {
		const conversation = await closedConversation(everywhere(HALVES));
		await expectOpens(conversation);

		withDatabase(conversation, (database) => database.prepare(change).run(conversation.ref.sessionId));

		const refused = { code: "session_store_projection_integrity" };
		await expect(SessionManager.open(conversation.ref)).rejects.toMatchObject(refused);
		await expect(SessionManager.openReadOnly(conversation.ref)).rejects.toMatchObject(refused);
	});
});

it("stores text without half an emoji exactly as it was written", async () => {
	const text = "whole \u{1f600}, cafe\u0301, a literal \ufffd\r\nand a second line";
	const conversation = await closedConversation(everywhere(text));

	expect(storedTexts(conversation)).toEqual({
		name: text,
		firstMessage: text,
		search: [text, text, text],
		error: text,
	});
	await expectOpens(conversation);
});
