import assert from "node:assert";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
	type Component,
	isInsideTerminalMultiplexer,
	type ProgramResume,
	programResumeSequence,
} from "../src/index.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const SPEC_TOKEN = "dummy-token-replace-me";
const SPEC_TIME = 1795543200;

function report(body: string): string {
	return `\x1b]7577;${body}\x1b\\`;
}

/** The fields of a report body whose mac verifies with `token`. */
function verified(body: string, token: string): Record<string, string> {
	const separator = body.lastIndexOf(":mac=");
	assert.ok(separator > 0, `a mac ends ${JSON.stringify(body)}`);
	const mac = createHash("sha256")
		.update(`${body.slice(0, separator)}:${token}`)
		.digest("hex");
	assert.strictEqual(body.slice(separator + ":mac=".length), mac, "the mac verifies");
	return Object.fromEntries(
		body
			.slice(0, separator)
			.split(":")
			.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
	);
}

function decodedArgv(fields: Record<string, string>): string[] {
	return (fields["argv"] ?? "").split(",").map((element) => Buffer.from(element, "base64").toString("utf8"));
}

function lines(...text: string[]): Component {
	return {
		render() {
			return createRenderFrame(text);
		},
		invalidate() {},
	};
}

describe("programResumeSequence", () => {
	const nvim = { pid: 74877, time: SPEC_TIME, token: SPEC_TOKEN };

	it("reproduces the spec's published reports", () => {
		assert.strictEqual(
			programResumeSequence({ ...nvim, argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"] }),
			report(
				"pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b",
			),
		);
		assert.strictEqual(
			programResumeSequence({ ...nvim, clear: true }),
			report(
				"pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93",
			),
		);
		assert.strictEqual(
			programResumeSequence({ ...nvim, argv: ["lazygit"], cwd: "/home/user/src/project" }),
			report(
				"pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1",
			),
		);
		assert.strictEqual(
			programResumeSequence({
				pid: 90412,
				time: SPEC_TIME,
				token: SPEC_TOKEN,
				argv: ["resume-wrap", "ssh", "devbox"],
			}),
			report(
				"pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65",
			),
		);
	});

	it("reports a clear for a command the protocol cannot carry", () => {
		const clear = programResumeSequence({ ...nvim, clear: true });
		const cases: Array<{ argv: string[]; cwd?: string }> = [
			{ argv: [] },
			{ argv: ["volt", "--session-dir", "/tmp/a\nb"] },
			{ argv: ["volt", "\u0085"] },
			{ argv: ["volt", "\u007f"] },
			{ argv: ["volt"], cwd: "/home/user/\tproject" },
			{ argv: ["volt", "\ud800"] },
			{ argv: ["volt", "x".repeat(2048)] },
			{ argv: Array.from({ length: 65 }, () => "a") },
		];
		for (const command of cases) {
			assert.strictEqual(programResumeSequence({ ...nvim, ...command }), clear, JSON.stringify(command));
		}
	});

	it("carries text the protocol allows, non-ASCII and Windows paths included", () => {
		const written = programResumeSequence({
			...nvim,
			argv: ["volt", "--profile", "työ"],
			cwd: "C:\\Users\\me\\code",
		});
		const fields = verified(written.slice("\x1b]7577;".length, -2), SPEC_TOKEN);
		assert.deepStrictEqual(decodedArgv(fields), ["volt", "--profile", "työ"]);
		assert.strictEqual(Buffer.from(fields["cwd"] ?? "", "base64").toString("utf8"), "C:\\Users\\me\\code");
	});
});

describe("isInsideTerminalMultiplexer", () => {
	it("detects tmux and screen", () => {
		assert.strictEqual(isInsideTerminalMultiplexer({ TMUX: "/tmp/tmux-1000/default,1,0" }), true);
		assert.strictEqual(isInsideTerminalMultiplexer({ TERM_PROGRAM: "tmux" }), true);
		assert.strictEqual(isInsideTerminalMultiplexer({ TERM: "screen-256color" }), true);
		assert.strictEqual(isInsideTerminalMultiplexer({ TERM: "tmux-256color" }), true);
		assert.strictEqual(isInsideTerminalMultiplexer({ TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" }), false);
		assert.strictEqual(isInsideTerminalMultiplexer({}), false);
	});
});

describe("TUI program resume", () => {
	const token = "a".repeat(22);
	const resume: ProgramResume = { argv: ["volt", "--session", "one"], cwd: "/home/user/project", token };

	function started(): { tui: TuiMainScreen; terminal: VirtualTerminal } {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiMainScreen(terminal);
		tui.addChild(lines("hello"));
		return { tui, terminal };
	}

	it("reports only while started, only when the command changes, with the current time", async () => {
		const { tui, terminal } = started();
		tui.setProgramResume(resume);
		await terminal.flush();
		assert.deepStrictEqual(terminal.programResumeReports, []);

		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(terminal.programResumeReports.length, 1);
		const fields = verified(terminal.programResumeReports[0] ?? "", token);
		assert.strictEqual(fields["pid"], String(process.pid));
		assert.ok(Math.abs(Number(fields["time"]) - Date.now() / 1000) < 5, "the time is now");
		assert.deepStrictEqual(decodedArgv(fields), resume.argv);
		assert.strictEqual(Buffer.from(fields["cwd"] ?? "", "base64").toString("utf8"), resume.cwd);

		tui.setProgramResume({ ...resume, argv: [...resume.argv] });
		await terminal.flush();
		assert.strictEqual(terminal.programResumeReports.length, 1, "the same command writes nothing");

		tui.setProgramResume({ ...resume, argv: ["volt", "--session", "two"] });
		await terminal.flush();
		assert.strictEqual(terminal.programResumeReports.length, 2);
		assert.deepStrictEqual(decodedArgv(verified(terminal.programResumeReports[1] ?? "", token)), [
			"volt",
			"--session",
			"two",
		]);
		tui.stop();
	});

	it("reports again on each start, and writes nothing as it stops", async () => {
		const { tui, terminal } = started();
		tui.setProgramResume(resume);
		tui.start();
		await terminal.waitForRender();
		tui.stop();
		await terminal.flush();
		assert.strictEqual(terminal.programResumeReports.length, 1, "stopping writes nothing");

		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(terminal.programResumeReports.length, 2);
		assert.deepStrictEqual(decodedArgv(verified(terminal.programResumeReports[1] ?? "", token)), resume.argv);
		tui.stop();
	});

	it("clears only a command it reported, with that report's token", async () => {
		const { tui, terminal } = started();
		tui.start();
		await terminal.waitForRender();
		tui.setProgramResume(undefined);
		await terminal.flush();
		assert.deepStrictEqual(terminal.programResumeReports, []);

		tui.setProgramResume(resume);
		tui.setProgramResume(undefined);
		tui.setProgramResume(undefined);
		await terminal.flush();
		assert.strictEqual(terminal.programResumeReports.length, 2);
		assert.strictEqual(verified(terminal.programResumeReports[1] ?? "", token)["clear"], "1");

		// A start after the clear reports nothing.
		tui.stop();
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(terminal.programResumeReports.length, 2);
		tui.stop();
	});
});
