import type { StopReason } from "@hansjm10/volt-ai";
import type { HostRequest, WorkOutcome } from "@hansjm10/volt-protocol";
import type { ProgramStatus, ProgramStatusBlockedKind, TerminalProgress } from "@hansjm10/volt-tui";
import { describe, expect, it } from "vitest";
import {
	blockedKindOf,
	type ProgramStatusInput,
	type ProgramStatusOutcome,
	type ProgramStatusShown,
	programStatus,
	programStatusOutcome,
	terminalProgressOf,
	workRunOutcome,
} from "../src/modes/interactive/program-status.ts";

const app = "volt";

function shown(working: boolean, outcome?: ProgramStatusOutcome): ProgramStatusShown {
	return { working, outcome };
}

function input(
	blocked: ProgramStatusBlockedKind[],
	conversation: ProgramStatusShown | undefined,
	held?: ProgramStatus,
): ProgramStatusInput {
	return { blocked, shown: conversation, held };
}

describe("programStatus", () => {
	it.each<[string, ProgramStatusInput, ProgramStatus | undefined]>([
		["idle with nothing run", input([], shown(false)), { state: "idle", app }],
		["working during a run or compaction", input([], shown(true)), { state: "working", app }],
		["done after a finished run", input([], shown(false, "done")), { state: "done", app }],
		["error after a failed run", input([], shown(false, "error")), { state: "error", app }],
		["working over an earlier outcome", input([], shown(true, "done")), { state: "working", app }],
		["blocked on a question", input(["question"], shown(true)), { state: "blocked", kind: "question", app }],
		[
			"a permission over a sign-in and a question",
			input(["question", "auth", "permission"], shown(true)),
			{ state: "blocked", kind: "permission", app },
		],
		["a sign-in over a question", input(["question", "auth"], shown(false)), { state: "blocked", kind: "auth", app }],
		[
			"blocked while no conversation shows (the trust prompt)",
			input(["permission"], undefined),
			{ state: "blocked", kind: "permission", app },
		],
		["nothing before a conversation first shows", input([], undefined), undefined],
		[
			"the held status while the client moves or reconnects",
			input([], undefined, { state: "working", app }),
			{ state: "working", app },
		],
	])("%s", (_name, value, expected) => {
		expect(programStatus(value)).toEqual(expected);
	});

	it("ends a manual /compact after a finished turn idle", () => {
		// The turn finished: done.
		let outcome = programStatusOutcome("stop");
		expect(programStatus(input([], shown(false, outcome)))).toEqual({ state: "done", app });
		// A compaction starts: the outcome clears, and it works.
		outcome = undefined;
		expect(programStatus(input([], shown(true, outcome)))).toEqual({ state: "working", app });
		// It ends with no run after it: idle, not the turn's done again.
		expect(programStatus(input([], shown(false, outcome)))).toEqual({ state: "idle", app });
	});
});

describe("programStatusOutcome", () => {
	it.each<[StopReason | undefined, ProgramStatusOutcome | undefined]>([
		["stop", "done"],
		["length", "done"],
		["toolUse", "done"],
		[undefined, "done"],
		["error", "error"],
		["aborted", undefined],
	])("%s -> %s", (stopReason, expected) => {
		expect(programStatusOutcome(stopReason)).toBe(expected);
	});
});

describe("workRunOutcome", () => {
	it.each<[WorkOutcome, ProgramStatusOutcome | undefined]>([
		["completed", "done"],
		["failed", "error"],
		["interrupted", "error"],
		["cancelled", undefined],
	])("%s -> %s", (outcome, expected) => {
		expect(workRunOutcome(outcome)).toBe(expected);
	});
});

describe("terminalProgressOf", () => {
	it.each<[ProgramStatus | undefined, TerminalProgress | undefined]>([
		[{ state: "blocked", kind: "permission", app }, "paused"],
		[{ state: "blocked", kind: "question", app }, "paused"],
		[{ state: "blocked", kind: "auth", app }, "paused"],
		[{ state: "working", app }, "indeterminate"],
		[{ state: "error", app }, "error"],
		[{ state: "done", app }, undefined],
		[{ state: "idle", app }, undefined],
		[undefined, undefined],
	])("%o -> %s", (status, expected) => {
		expect(terminalProgressOf(status)).toBe(expected);
	});
});

describe("blockedKindOf", () => {
	const requests: Array<[HostRequest, boolean, ProgramStatusBlockedKind | undefined]> = [
		[{ kind: "approval", title: "Run it?" } as HostRequest, false, "permission"],
		[{ kind: "confirm", title: "Proceed?", message: "Continue?" }, false, "permission"],
		[{ kind: "select", title: "Pick", options: ["a", "b"] }, false, "question"],
		[{ kind: "input", title: "Name" }, false, "question"],
		[{ kind: "input", title: "API key", secret: true }, true, "auth"],
		[{ kind: "editor", title: "Edit" }, false, "question"],
		[{ kind: "user_input", questions: [] } as unknown as HostRequest, false, "question"],
		[{ kind: "provider_auth" } as HostRequest, false, "auth"],
		[{ kind: "editor_text" }, false, undefined],
		[{ kind: "mcp_auth" } as HostRequest, false, undefined],
	];
	it.each(requests)("%o (signing in: %s) -> %s", (request, signingIn, expected) => {
		expect(blockedKindOf(request, signingIn)).toBe(expected);
	});
});
