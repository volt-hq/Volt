/**
 * Regression #1878: a prompt template whose `description` or `argument-hint`
 * YAML reads as a list, a number or a boolean took every extension command,
 * skill and template out of completion, and one whose frontmatter is not valid
 * YAML was skipped without a word. The first is offered as it is written; the
 * second is named under `[Prompt conflicts]`, at the start and after `/reload`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IntentDescriptor, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import type { AutocompleteItem, AutocompleteProvider } from "@hansjm10/volt-tui";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const CTRL_SHIFT_U = "\x1b[117;6u";
const NOT_LOADED = "Could not load the conversation's commands";
const PROMPT_CONFLICTS = "[Prompt conflicts]";

/** Templates with a value YAML does not read as text, and the text completion shows for each. */
const AS_WRITTEN = [
	{ name: "hint", frontmatter: "description: Summarize a file\nargument-hint: [file]", shown: "[file]" },
	{ name: "count", frontmatter: "description: Count things\nargument-hint: 5", shown: "5" },
	{ name: "choice", frontmatter: "description: Choose one\nargument-hint: [a|b]", shown: "[a|b]" },
	{ name: "year", frontmatter: "description: 2026", shown: "2026" },
	{ name: "flag", frontmatter: "description: true", shown: "true" },
	{ name: "wip", frontmatter: "description: [wip]", shown: "[wip]" },
];

const cleanups: Array<() => Promise<unknown> | unknown> = [];
let folder: string;
let ran: string[];

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "volt-1878-"));
	cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
	ran = [];
	const skill = join(folder, "skills", "lint-check");
	mkdirSync(skill, { recursive: true });
	writeFileSync(join(skill, "SKILL.md"), "---\nname: lint-check\ndescription: Check the lint rules\n---\nRun lint.\n");
});

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/** Write a template into the `prompts` folder, or another one; resolves its path. */
function writeTemplate(name: string, frontmatter: string, body: string, into = "prompts"): string {
	mkdirSync(join(folder, into), { recursive: true });
	const path = join(folder, into, `${name}.md`);
	writeFileSync(path, `---\n${frontmatter}\n---\n${body}\n`);
	return path;
}

const extension: ExtensionFactory = (volt) => {
	volt.registerCommand("deploy", { description: "Deploy the app", handler: async () => {} });
	volt.registerIntent("ping", {
		label: "Ping",
		input: Type.Object({}),
		handler: async () => {
			ran.push("ping");
		},
	});
	volt.registerShortcut("ctrl+shift+u", { description: "Ping the extension", intent: "ping" });
};

/** The terminal, wide enough that no path wraps, with the extension, the skill and the templates of `promptFolders`. */
async function start(promptFolders = ["prompts"]): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		extension,
		skillPaths: [join(folder, "skills")],
		promptTemplatePaths: promptFolders.map((name) => join(folder, name)),
	});
	cleanups.push(() => harness.cleanup());
	return { harness, tui: await harness.startMode({ columns: 200, rows: 40 }) };
}

/** What completion offers after `/`, by name. */
async function offered(tui: TuiModeFixture): Promise<Map<string, AutocompleteItem>> {
	const { defaultEditor } = tui.mode as unknown as { defaultEditor: { autocompleteProvider: AutocompleteProvider } };
	const listed = await defaultEditor.autocompleteProvider.getSuggestions(["/"], 0, 1, {
		signal: new AbortController().signal,
	});
	return new Map(listed?.items.map((item) => [item.value.replace(/^\//, "").trim(), item]));
}

async function promptDiagnostics(tui: TuiModeFixture) {
	const { diagnostics } = await tui.store.client.query("resources");
	return diagnostics.filter((diagnostic) => diagnostic.resource === "prompt");
}

async function reload(tui: TuiModeFixture): Promise<string> {
	await tui.submit("/reload");
	return waitForScreen(tui, "Reloaded keybindings");
}

describe("regression #1878: a template value YAML does not read as text", () => {
	beforeEach(() => {
		for (const { name, frontmatter } of AS_WRITTEN) writeTemplate(name, frontmatter, "Summarize $1.");
		writeTemplate("quoted", 'description: Summarize a file\nargument-hint: "[file]"', "Summarize $1.");
	});

	it("is offered as it is written, beside the extension's command and shortcut, the skill and the other templates", async () => {
		const { harness, tui } = await start();
		expect(await renderedScreen(tui)).not.toContain(NOT_LOADED);
		expect(await promptDiagnostics(tui)).toEqual([]);

		const items = await offered(tui);
		expect([...items.keys()]).toEqual(expect.arrayContaining(["deploy", "skill:lint-check", "quoted"]));
		for (const { name, shown } of AS_WRITTEN) expect(items.get(name)?.description).toContain(shown);
		expect(items.get("quoted")?.description).toContain("[file]");
		expect(items.get("hint")?.description).toBe(items.get("quoted")?.description);

		tui.terminal.sendInput(CTRL_SHIFT_U);
		await vi.waitFor(() => expect(ran).toEqual(["ping"]));

		await tui.submit("/hint a.ts");
		await waitForScreen(tui, "Summarize a.ts.");
		await tui.store.client.waitForIdle(10_000);
		expect(harness.startup.session.messages.find((message) => message.role === "user")).toMatchObject({
			content: [{ type: "text", text: "Summarize a.ts." }],
		});
	});

	it("reaches a paired phone in the list of intents", async () => {
		const { harness } = await start();
		const conversation = harness.startup;
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
			redaction: { workspacePath: conversation.cwd },
			redirect: {},
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await phone.close();
			await connection.close().catch(() => undefined);
		});
		await phone.hello();
		await phone.subscribe(conversation.id);

		const answer = await phone.query("intents");
		if (answer.type !== "result") throw new Error(`The intents query failed: ${JSON.stringify(answer)}`);
		const { intents } = answer.data as { intents: IntentDescriptor[] };
		const examples = intents.flatMap((intent) => (intent.slash === undefined ? [] : [intent.slash.example]));
		expect(examples).toEqual(
			expect.arrayContaining(["/hint [file]", "/quoted [file]", "/count 5", "/choice [a|b]", "/skill:lint-check"]),
		);
		for (const [name, description] of Object.entries({ year: "2026", flag: "true", wip: "[wip]" })) {
			expect(intents.find((intent) => intent.slash?.name === name)?.description).toBe(description);
		}
	});
});

describe("regression #1878: a template whose frontmatter is not valid YAML", () => {
	const REASON = "Nested mappings are not allowed in compact mappings at line 2";

	beforeEach(() => {
		writeTemplate("summarize", "description: Summarize a file", "Summarize $1.");
	});

	it("is named with its path and the reason at the start and after /reload, until it is corrected", async () => {
		const broken = writeTemplate("fixtest", "description: Fix: repair a failing test", "Repair $1.");
		const { tui } = await start();
		const named = [
			{
				resource: "prompt",
				type: "warning",
				path: broken,
				message: expect.stringContaining(`${REASON}, column 14`),
			},
		];
		await waitForScreen(tui, PROMPT_CONFLICTS, "fixtest.md", REASON);
		expect(await promptDiagnostics(tui)).toMatchObject(named);
		expect([...(await offered(tui)).keys()]).toEqual(
			expect.arrayContaining(["summarize", "deploy", "skill:lint-check"]),
		);
		expect((await offered(tui)).has("fixtest")).toBe(false);

		const reloaded = await reload(tui);
		for (const text of [PROMPT_CONFLICTS, "fixtest.md", REASON]) expect(reloaded).toContain(text);
		expect(await promptDiagnostics(tui)).toMatchObject(named);

		writeTemplate("fixtest", 'description: "Fix: repair a failing test"', "Repair $1.");
		const corrected = await reload(tui);
		for (const text of [PROMPT_CONFLICTS, "fixtest.md"]) expect(corrected).not.toContain(text);
		expect(await promptDiagnostics(tui)).toEqual([]);
		expect((await offered(tui)).get("fixtest")?.description).toContain("Fix: repair a failing test");
	});

	it("is named beside templates of the same name", async () => {
		const broken = writeTemplate("fixtest", "description: Fix: repair a failing test", "Repair $1.");
		const second = writeTemplate("summarize", "description: Another summary", "Sum up $1.", "more");
		const { tui } = await start(["prompts", "more"]);

		await waitForScreen(tui, PROMPT_CONFLICTS, "fixtest.md", REASON, '"summarize" collision');
		const diagnostics = await promptDiagnostics(tui);
		expect(diagnostics).toHaveLength(2);
		expect(diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "warning", path: broken }),
				expect.objectContaining({ type: "collision", path: second }),
			]),
		);
	});
});
