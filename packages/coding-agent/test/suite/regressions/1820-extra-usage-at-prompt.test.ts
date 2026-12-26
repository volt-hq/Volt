/**
 * A sign-in changes what a Claude model draws on without changing the model:
 * the warning that an Anthropic subscription's extra usage is billed shows at
 * the next prompt of each conversation it concerns (#1820), once, and asking
 * for it runs no command that prints an API key.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxProvider, type FauxProvider, fauxAssistantMessage, getModels } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InProcessConnector } from "../../../src/client/in-process-connector.ts";
import type { AuthCredential, AuthStorage } from "../../../src/core/auth-storage.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import type { TranscriptRows } from "../../../src/modes/interactive/client/transcript-rows.ts";
import { createLiveRecorder, type LiveRecorder } from "../../utilities/live-recorder.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const [claude, otherClaude] = getModels("anthropic");
if (!claude || !otherClaude) throw new Error("Volt lists fewer than two Anthropic models");

/** Every conversation runs the Claude model, unless its log or a test names another. */
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
	defaultProvider: "anthropic",
	defaultModel: claude.id,
};
const COLUMNS = 200;
const EXTRA_USAGE = "Anthropic subscription auth is active";

const API_KEY: AuthCredential = { type: "api_key", key: "sk-ant-api03-test" };

/** The credential of the subscription login number `count`. */
function subscription(count = 0): Extract<AuthCredential, { type: "oauth" }> {
	return {
		type: "oauth",
		access: `sk-ant-oat01-test-${count}`,
		refresh: "refresh",
		expires: Date.now() + 86_400_000,
	};
}

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.unstubAllEnvs();
});

interface Fixture {
	readonly harness: TuiHarness;
	/** What answers the requests to Claude models. */
	readonly anthropic: FauxProvider;
	/** The credentials every conversation of the host uses. */
	readonly authStorage: AuthStorage;
}

/** A terminal, and the notices raised in the conversation it opened on. */
interface Terminal {
	readonly tui: TuiModeFixture;
	readonly live: LiveRecorder;
}

/** A host whose Claude models answer without a network, and whose Anthropic sign-in ends at once. */
async function create(credential: AuthCredential | undefined, options: TuiHarnessOptions = {}): Promise<Fixture> {
	for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"]) vi.stubEnv(name, undefined);
	const anthropic = createFauxProvider({ provider: "anthropic", api: "anthropic-messages" });
	let logins = 0;
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		modelFromLog: true,
		extension: (volt) =>
			volt.registerProvider("anthropic", {
				name: "Anthropic",
				api: "anthropic-messages",
				streamSimple: anthropic.streamSimple,
				oauth: {
					name: "Anthropic",
					login: async () => subscription(++logins),
					refreshToken: async (credentials) => credentials,
					getApiKey: (credentials) => credentials.access,
				},
			}),
		...options,
	});
	cleanups.push(() => harness.cleanup());
	const { authStorage } = harness.startup.session.modelRegistry;
	if (credential) authStorage.set("anthropic", credential);
	return { harness, anthropic, authStorage };
}

/** A terminal on `conversation`: the one the harness started with, or another of its host. */
async function openTerminal(
	{ harness }: Fixture,
	tuiMode: "regular" | "fullscreen",
	conversation: HostedConversation = harness.startup,
): Promise<Terminal> {
	const live = createLiveRecorder();
	cleanups.push(conversation.session.liveState.attach("recorder", live));
	if (conversation === harness.startup) return { tui: await harness.startMode({ tuiMode, columns: COLUMNS }), live };
	const connector = InProcessConnector.start({ host: harness.host, conversation });
	// Last of all: the harness stops the terminals first.
	cleanups.unshift(() => connector.dispose());
	return { tui: await harness.startMode({ tuiMode, columns: COLUMNS, connector }), live };
}

/** Send `question`, and wait until its run ended. */
async function ask({ harness, anthropic }: Fixture, { tui }: Terminal, question: string): Promise<void> {
	const reply = `reply to ${question}`;
	for (const provider of [anthropic, harness.faux]) provider.setResponses([fauxAssistantMessage(reply)]);
	await tui.submit(question);
	await waitForScreen(tui, reply);
	await tui.store.client.waitForIdle();
}

/** Sign in to the Claude subscription with /login. */
async function signIn({ authStorage }: Fixture, { tui }: Terminal): Promise<void> {
	const before = authStorage.get("anthropic");
	void tui.submit("/login");
	await choose(tui, "Use a subscription");
	await waitForScreen(tui, "Select provider to configure:");
	await choose(tui, "Anthropic");
	await vi.waitFor(() => {
		expect(authStorage.get("anthropic")).not.toBe(before);
		expect(authStorage.get("anthropic")).toMatchObject({ type: "oauth" });
	});
	await waitForScreen(tui, "Logged in to Anthropic");
}

async function switchTo({ tui }: Terminal, provider: string, modelId: string): Promise<void> {
	await tui.submit(`/model ${provider}/${modelId}`);
	expect(tui.store.state.model).toMatchObject({ provider, modelId });
}

/**
 * How often the conversation the terminal opened on raised the warning, and
 * how often the chat shows it, once the checks made before have answered: the
 * check of a later query comes after them.
 */
async function warnings({ tui, live }: Terminal): Promise<{ raised: number; shown: number }> {
	await tui.store.client.query("resources");
	await renderedScreen(tui);
	const { chatContainer } = tui.mode as unknown as { chatContainer: TranscriptRows };
	return {
		raised: live.notices().filter(([, message]) => message.startsWith(EXTRA_USAGE)).length,
		shown: chatContainer.render(COLUMNS).lines.join("\n").split(EXTRA_USAGE).length - 1,
	};
}

const NONE = { raised: 0, shown: 0 };
const ONCE = { raised: 1, shown: 1 };

describe.each(["regular", "fullscreen"] as const)(
	"regression #1820: the extra-usage warning at a prompt, %s mode",
	(tuiMode) => {
		async function start(
			credential: AuthCredential | undefined,
			options?: TuiHarnessOptions,
		): Promise<{ fixture: Fixture; terminal: Terminal }> {
			const fixture = await create(credential, options);
			return { fixture, terminal: await openTerminal(fixture, tuiMode) };
		}

		/** Store a conversation on a Claude model, for /resume. */
		async function storeOnClaude({ harness }: Fixture): Promise<SessionReference> {
			const manager = await SessionManager.create(harness.startup.cwd, harness.sessionDir);
			await manager.logWriter.appendMessage({ role: "user", content: "stored question", timestamp: Date.now() });
			await manager.logWriter.appendMessage(fauxAssistantMessage("stored reply"));
			await manager.logWriter.appendModelChange("anthropic", claude!.id);
			const ref = manager.getSessionRef();
			if (!ref) throw new Error("The session is not stored");
			await manager.closePersistence();
			return ref;
		}

		it("shows once at the first prompt after /login replaced an API key, and is not repeated", async () => {
			const { fixture, terminal } = await start(API_KEY);
			const { tui } = terminal;
			await ask(fixture, terminal, "with a key");
			expect(await warnings(terminal)).toEqual(NONE);
			await signIn(fixture, terminal);
			expect(await warnings(terminal)).toEqual(NONE);
			await ask(fixture, terminal, "signed in");
			expect(await warnings(terminal)).toEqual(ONCE);

			await ask(fixture, terminal, "once more");
			await switchTo(terminal, "anthropic", otherClaude.id);
			await ask(fixture, terminal, "on another model");
			await signIn(fixture, terminal);
			await ask(fixture, terminal, "signed in again");
			expect(await warnings(terminal)).toEqual(ONCE);

			// The chat of each conversation opened from here on does not show it.
			await tui.submit("/clear");
			await waitForScreen(tui, "New session started");
			expect(tui.store.state.model).toMatchObject({ provider: "anthropic" });
			expect(await warnings(terminal)).toMatchObject({ shown: 0 });
			await ask(fixture, terminal, "after the clear");
			expect(await warnings(terminal)).toMatchObject({ shown: 0 });

			expect(await tui.resume(await storeOnClaude(fixture))).toMatchObject({ cancelled: false });
			await waitForScreen(tui, "stored reply");
			expect(tui.store.state.model).toMatchObject({ provider: "anthropic" });
			expect(await warnings(terminal)).toMatchObject({ shown: 0 });
			await ask(fixture, terminal, "after the resume");
			expect(await warnings(terminal)).toMatchObject({ shown: 0 });
		});

		it("shows once at the first prompt when the conversation opened on its default model without a credential", async () => {
			const { fixture, terminal } = await start(undefined);
			expect(terminal.tui.store.state.model).toMatchObject({ provider: "anthropic", modelId: claude.id });
			await signIn(fixture, terminal);
			expect(await warnings(terminal)).toEqual(NONE);
			await ask(fixture, terminal, "signed in");
			expect(await warnings(terminal)).toEqual(ONCE);
			await ask(fixture, terminal, "once more");
			expect(await warnings(terminal)).toEqual(ONCE);
		});

		it("shows in a second open conversation at its own next prompt, and not while it stays idle", async () => {
			const { fixture, terminal } = await start(API_KEY, { whenUnattached: "keep" });
			const second = await openTerminal(fixture, tuiMode, await fixture.harness.openStartup());
			await ask(fixture, second, "second with a key");
			await signIn(fixture, terminal);
			await ask(fixture, terminal, "first signed in");
			expect(await warnings(terminal)).toEqual(ONCE);
			expect(await warnings(second)).toEqual(NONE);

			await ask(fixture, second, "second signed in");
			expect(await warnings(second)).toEqual(ONCE);
			await ask(fixture, second, "second once more");
			expect(await warnings(second)).toEqual(ONCE);
			expect(await warnings(terminal)).toEqual(ONCE);
		});

		it("shows once at the prompt after the credential was changed elsewhere, and not at /reload", async () => {
			const { fixture, terminal } = await start(API_KEY);
			await ask(fixture, terminal, "with a key");
			fixture.authStorage.set("anthropic", subscription());
			await terminal.tui.submit("/reload");
			await waitForScreen(terminal.tui, "Reloaded keybindings");
			expect(await warnings(terminal)).toEqual(NONE);
			await ask(fixture, terminal, "after the reload");
			expect(await warnings(terminal)).toEqual(ONCE);
			await ask(fixture, terminal, "once more");
			expect(await warnings(terminal)).toEqual(ONCE);
		});

		it("does not show when the user turned it off", async () => {
			const { fixture, terminal } = await start(API_KEY, {
				globalSettings: { ...SETTINGS, warnings: { anthropicExtraUsage: false } },
			});
			await signIn(fixture, terminal);
			for (const question of ["signed in", "once more"]) {
				await ask(fixture, terminal, question);
				expect(await warnings(terminal), question).toEqual(NONE);
			}
		});

		it("does not show with an API key", async () => {
			const { fixture, terminal } = await start(API_KEY);
			for (const question of ["with a key", "once more"]) {
				await ask(fixture, terminal, question);
				expect(await warnings(terminal), question).toEqual(NONE);
			}
		});

		it("does not show on another provider's model, then once at the switch to Claude", async () => {
			const { fixture, terminal } = await start(API_KEY, {
				globalSettings: { ...SETTINGS, defaultProvider: "faux", defaultModel: "faux-1" },
			});
			await signIn(fixture, terminal);
			for (const question of ["signed in", "once more"]) {
				await ask(fixture, terminal, question);
				expect(await warnings(terminal), question).toEqual(NONE);
			}
			expect(terminal.tui.store.state.model).toMatchObject({ provider: "faux" });

			await switchTo(terminal, "anthropic", claude.id);
			expect(await warnings(terminal)).toEqual(ONCE);
			await ask(fixture, terminal, "on Claude");
			expect(await warnings(terminal)).toEqual(ONCE);
		});

		it("shows at the opening of a conversation on Claude with a stored subscription, and not at its prompts", async () => {
			const fixture = await create(subscription());
			const terminal = await openTerminal(fixture, tuiMode, await fixture.harness.openStartup());
			const atOpening = { raised: 0, shown: 1 };
			expect(await warnings(terminal)).toEqual(atOpening);
			for (const question of ["a question", "once more"]) {
				await ask(fixture, terminal, question);
				expect(await warnings(terminal), question).toEqual(atOpening);
			}
		});
	},
);

it("regression #1820: a prompt runs the command that prints the API key only for its request", async () => {
	let runsFile = "";
	const fixture = await create(undefined, {
		beforeCreate: (manager) => {
			// Forward slashes: the shell that runs the command on Windows may read a backslash as an escape.
			runsFile = join(manager.getCwd(), "key-runs.txt").replaceAll("\\", "/");
			const apiKey = `!echo run >> "${runsFile}" && echo sk-ant-api03-test`;
			writeFileSync(
				join(manager.getCwd(), "models.json"),
				JSON.stringify({ providers: { anthropic: { baseUrl: claude.baseUrl, apiKey } } }),
			);
		},
	});
	const terminal = await openTerminal(fixture, "regular");
	const keyRuns = (): number => (existsSync(runsFile) ? readFileSync(runsFile, "utf8").trim().split("\n").length : 0);
	// An unnamed conversation asks the model for a name, which takes the key once more.
	await terminal.tui.submit("/name key runs");
	// The checks at the opening take the key too: this one comes after them.
	expect(await warnings(terminal)).toEqual(NONE);

	for (const question of ["first question", "second question"]) {
		const before = { runs: keyRuns(), requests: fixture.anthropic.state.callCount };
		expect(before.runs).toBeGreaterThan(0);
		await ask(fixture, terminal, question);
		expect({ runs: keyRuns(), requests: fixture.anthropic.state.callCount }, question).toEqual({
			runs: before.runs + 1,
			requests: before.requests + 1,
		});
	}
	expect(fixture.anthropic.state.simpleCallCount).toBe(0);
});
