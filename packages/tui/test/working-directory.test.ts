import assert from "node:assert";
import * as os from "node:os";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
	type Component,
	readsConEmuWorkingDirectory,
	type WorkingDirectoryContext,
	workingDirectorySequence,
} from "../src/index.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const linux: WorkingDirectoryContext = { hostname: "devbox", platform: "linux", env: {} };
const windowsTerminal: WorkingDirectoryContext = {
	hostname: "DESKTOP-1",
	platform: "win32",
	env: { WT_SESSION: "8a1b2c3d" },
};

describe("workingDirectorySequence", () => {
	it("percent-encodes spaces in a file URL that names the host", () => {
		assert.strictEqual(
			workingDirectorySequence("/home/me/my project", linux),
			"\x1b]7;file://devbox/home/me/my%20project\x07",
		);
	});

	it("percent-encodes a non-ASCII path as UTF-8", () => {
		assert.strictEqual(
			workingDirectorySequence("/home/me/työ/日本", linux),
			"\x1b]7;file://devbox/home/me/ty%C3%B6/%E6%97%A5%E6%9C%AC\x07",
		);
	});

	it("percent-encodes URL delimiters", () => {
		assert.strictEqual(workingDirectorySequence("/tmp/a%b#c?d", linux), "\x1b]7;file://devbox/tmp/a%25b%23c%3Fd\x07");
	});

	it("reports nothing for a path with a control character, which the URL could not carry as it is", () => {
		assert.strictEqual(workingDirectorySequence("/tmp/a\nb", linux), "");
		assert.strictEqual(workingDirectorySequence("/tmp/ab\x07", linux), "");
		assert.strictEqual(workingDirectorySequence("C:\\a\x9bb", windowsTerminal), "");
	});

	it("reports the root with one slash", () => {
		assert.strictEqual(workingDirectorySequence("/", linux), "\x1b]7;file://devbox/\x07");
	});

	it("reports a Windows path with its drive, and the native path as OSC 9;9 in Windows Terminal", () => {
		assert.strictEqual(
			workingDirectorySequence("C:\\Users\\me\\My Code", windowsTerminal),
			'\x1b]7;file://DESKTOP-1/C:/Users/me/My%20Code\x07\x1b]9;9;"C:\\Users\\me\\My Code"\x07',
		);
	});

	it("names a UNC path's server as the host", () => {
		assert.strictEqual(
			workingDirectorySequence("\\\\server\\share\\dir", windowsTerminal),
			'\x1b]7;file://server/share/dir\x07\x1b]9;9;"\\\\server\\share\\dir"\x07',
		);
	});

	it("leaves out a hostname the URL cannot carry", () => {
		assert.strictEqual(
			workingDirectorySequence("/home/me", { ...linux, hostname: "bad host/x" }),
			"\x1b]7;file:///home/me\x07",
		);
	});

	it("writes OSC 9;9 only where it is read", () => {
		assert.strictEqual(
			workingDirectorySequence("C:\\Users\\me", { ...windowsTerminal, env: {} }),
			"\x1b]7;file://DESKTOP-1/C:/Users/me\x07",
		);
	});
});

describe("readsConEmuWorkingDirectory", () => {
	it("is Windows Terminal and ConEmu on Windows", () => {
		assert.strictEqual(readsConEmuWorkingDirectory({ platform: "win32", env: { WT_SESSION: "x" } }), true);
		assert.strictEqual(readsConEmuWorkingDirectory({ platform: "win32", env: { ConEmuANSI: "ON" } }), true);
		assert.strictEqual(readsConEmuWorkingDirectory({ platform: "win32", env: {} }), false);
		// iTerm2 shows any OSC 9 as a notification; WSL paths are not Windows paths.
		assert.strictEqual(
			readsConEmuWorkingDirectory({ platform: "darwin", env: { TERM_PROGRAM: "iTerm.app" } }),
			false,
		);
		assert.strictEqual(readsConEmuWorkingDirectory({ platform: "linux", env: { WT_SESSION: "x" } }), false);
	});
});

describe("TUI working directory", () => {
	const project = process.platform === "win32" ? "C:\\work\\other project" : "/work/other project";

	/** The URL OSC 7 carries for `cwd` on this host. */
	function url(cwd: string): string {
		return `file://${os.hostname()}${pathToFileURL(cwd).pathname.replace(/^\/+/, "/")}`;
	}

	function started(): { tui: TuiMainScreen; terminal: VirtualTerminal } {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiMainScreen(terminal);
		const text: Component = { render: () => createRenderFrame(["hello"]), invalidate() {} };
		tui.addChild(text);
		return { tui, terminal };
	}

	it("reports only while started, and only when the directory changes", async () => {
		const { tui, terminal } = started();
		tui.setWorkingDirectory(project);
		await terminal.flush();
		assert.deepStrictEqual(terminal.workingDirectoryReports, []);

		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.workingDirectoryReports, [url(project)]);

		tui.setWorkingDirectory(project);
		await terminal.flush();
		assert.strictEqual(terminal.workingDirectoryReports.length, 1, "the same directory writes nothing");
		tui.stop();
	});

	it("reports the process's own directory as it stops, and the conversation's again on start", async () => {
		const { tui, terminal } = started();
		tui.setWorkingDirectory(project);
		tui.start();
		await terminal.waitForRender();
		tui.stop();
		await terminal.flush();
		assert.deepStrictEqual(terminal.workingDirectoryReports, [url(project), url(process.cwd())]);

		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.workingDirectoryReports.at(-1), url(project));
		tui.stop();
	});

	it("reports the process's own directory in place of one it reported when the directory goes away", async () => {
		const { tui, terminal } = started();
		tui.start();
		await terminal.waitForRender();
		tui.setWorkingDirectory(undefined);
		await terminal.flush();
		assert.deepStrictEqual(terminal.workingDirectoryReports, [], "nothing to restore");

		tui.setWorkingDirectory(project);
		tui.setWorkingDirectory(undefined);
		tui.setWorkingDirectory(undefined);
		await terminal.flush();
		assert.deepStrictEqual(terminal.workingDirectoryReports, [url(project), url(process.cwd())]);

		// Stopping without a reported directory writes nothing.
		tui.stop();
		await terminal.flush();
		assert.strictEqual(terminal.workingDirectoryReports.length, 2);
	});
});
