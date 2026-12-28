/** A full-history search can reverse the order of the rows in `/resume` and `volt -r` (#2037). */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { selectSession } from "../../../src/cli/session-picker.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { SessionManager, type SessionReference } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { type TerminalView, views } from "../../../src/modes/interactive/terminal-view.ts";
import { createTuiHarness, waitForScreen } from "../tui-harness.ts";

const DOWN = "\x1b[B";
const ENTER = "\r";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

interface Stored {
	ref: SessionReference;
	messages: string[];
}

async function seed(cwd: string, sessionDir: string) {
	async function store(...messages: string[]): Promise<Stored> {
		const manager = await SessionManager.create(cwd, sessionDir);
		try {
			for (const content of messages) {
				await manager.logWriter.appendMessage({ role: "user", content, timestamp: Date.now() });
			}
			const ref = manager.getSessionRef();
			if (!ref) throw new Error("The conversation is not stored");
			return { ref, messages };
		} finally {
			await manager.closePersistence();
		}
	}
	return { refunds: await store("refunds"), taxes: await store("taxes are due", "r re") };
}

async function openResume() {
	const harness = await createTuiHarness({
		globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
	});
	cleanups.push(() => harness.cleanup());
	const sessions = await seed(harness.startup.cwd, harness.sessionDir);
	const tui = await harness.startMode({ columns: 80, rows: 24 });
	tui.terminal.sendInput("/resume");
	tui.terminal.sendInput(ENTER);
	return {
		terminal: tui.terminal,
		sessions,
		async expectOpened({ ref, messages }: Stored) {
			await waitForScreen(tui, "Resumed session", ...messages);
			expect(tui.store.conversation).toBe(ref.sessionId);
		},
	};
}

async function openStartup() {
	const cwd = mkdtempSync(join(tmpdir(), "volt-2037-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	vi.stubEnv(ENV_AGENT_DIR, cwd);
	initTheme("dark");
	const sessionDir = join(cwd, "sessions");
	const sessions = await seed(cwd, sessionDir);
	const terminal = new VirtualTerminal(60, 24);
	const disconnect = new AbortController();
	const view: TerminalView = {
		terminal,
		env: process.env,
		disconnected: disconnect.signal,
		finished: Promise.resolve(),
		finish: () => {},
		foreground: async () => "not started",
	};
	const picked = views.run(view, () =>
		selectSession(
			(progress, query) =>
				query ? SessionManager.search(cwd, query, sessionDir) : SessionManager.list(cwd, sessionDir, progress),
			(progress, query) =>
				query ? SessionManager.searchAll(query, sessionDir) : SessionManager.listAll(sessionDir, progress),
			join(cwd, "scratch"),
			cwd,
		),
	);
	cleanups.push(async () => {
		disconnect.abort();
		await picked;
		setKeybindings(new KeybindingsManager());
	});
	return {
		terminal,
		sessions,
		async expectOpened({ ref, messages }: Stored) {
			const selected = await picked;
			expect(selected).toEqual(ref);
			const reopened = await SessionManager.open(selected!);
			try {
				expect(reopened.getConversationState().context.messages).toMatchObject(
					messages.map((content) => ({ role: "user", content })),
				);
			} finally {
				await reopened.closePersistence();
			}
		},
	};
}

/** Read the marker and both titles once the header shows the requested search state. */
async function rows(terminal: VirtualTerminal, header: string): Promise<string[]> {
	return vi.waitFor(
		async () => {
			const lines = await terminal.flushAndGetViewport();
			expect(lines.join("\n")).toContain(header);
			const titles = lines.flatMap((line) => /^([› ] (?:refunds|taxes are due)) +/.exec(line)?.[1] ?? []);
			expect(titles).toHaveLength(2);
			return titles;
		},
		{ timeout: 5_000 },
	);
}

describe.each([
	{ picker: "/resume", open: openResume },
	{ picker: "volt -r", open: openStartup },
])("selection in $picker (#2037)", ({ open }) => {
	describe.each(["r", "re"])("searching for %s", (query) => {
		it.each([
			{ down: false, when: "before" },
			{ down: false, when: "after" },
			{ down: true, when: "before" },
			{ down: true, when: "after" },
		])("opens the highlighted conversation with Enter $when completion (Down: $down)", async ({ down, when }) => {
			const { terminal, sessions, expectOpened } = await open();
			await rows(terminal, "◉ Current Folder");

			// Let the store rank the real histories, but hold its answer until we have read the provisional rows.
			const release = Promise.withResolvers<void>();
			const search = SessionManager.search;
			const held = vi.spyOn(SessionManager, "search").mockImplementationOnce(async (...args) => {
				const result = await search(...args);
				await release.promise;
				return result;
			});
			cleanups.push(release.resolve);
			for (const key of query) terminal.sendInput(key);
			if (down) terminal.sendInput(DOWN);
			await vi.waitFor(() => expect(held).toHaveBeenCalledOnce());
			const provisional = down ? ["  refunds", "› taxes are due"] : ["› refunds", "  taxes are due"];
			expect(await rows(terminal, "Loading")).toEqual(provisional);
			if (when === "after") {
				release.resolve();
				expect(await rows(terminal, "◉ Current Folder")).toEqual(provisional.toReversed());
			}
			terminal.sendInput(ENTER);
			// The host handles the resume request behind the outstanding search.
			if (when === "before") release.resolve();
			await held.mock.results[0]!.value;
			await expectOpened(down ? sessions.taxes : sessions.refunds);
		});
	});
});
