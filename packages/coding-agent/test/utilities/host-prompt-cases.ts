import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";

/**
 * A host prompt and how the user meets it: the keys typed once it shows, or
 * `abort` (whoever asked stops waiting) or its timeout passing instead;
 * `expected` is what every terminal client answers.
 */
export interface HostPromptCase {
	readonly name: string;
	readonly request: HostPromptRequest;
	readonly keys: readonly string[];
	readonly abort?: boolean;
	readonly expected: HostResponse | undefined;
}

/** The same prompts the startup terminal and the TUI answer: each title is unique, so a test can wait for it. */
export const HOST_PROMPT_CASES: readonly HostPromptCase[] = [
	{
		name: "a confirmation answered on its second option",
		request: { kind: "confirm", title: "Confirm answered?", message: "/work/project" },
		keys: [DOWN, ENTER],
		expected: { confirmed: true },
	},
	{
		name: "a confirmation answered on its first option",
		request: { kind: "confirm", title: "Confirm defaulted?", message: "/work/project" },
		keys: [ENTER],
		expected: { confirmed: false },
	},
	{
		name: "a selection answered",
		request: { kind: "select", title: "Select answered?", options: ["Do not trust", "Trust"] },
		keys: [DOWN, ENTER],
		expected: { value: "Trust" },
	},
	{
		name: "an input answered",
		request: { kind: "input", title: "Input answered?" },
		keys: ["ok", ENTER],
		expected: { value: "ok" },
	},
	{
		name: "a confirmation the user cancels",
		request: { kind: "confirm", title: "Confirm cancelled?", message: "/work/project" },
		keys: [ESCAPE],
		expected: { cancelled: true },
	},
	{
		name: "an input the user cancels",
		request: { kind: "input", title: "Input cancelled?" },
		keys: [ESCAPE],
		expected: { cancelled: true },
	},
	{
		name: "a selection whose timeout passes",
		request: { kind: "select", title: "Select timed out?", options: ["Do not trust", "Trust"], timeoutMs: 300 },
		keys: [],
		expected: { cancelled: true },
	},
	{
		name: "a selection whose asker stops waiting",
		request: { kind: "select", title: "Select aborted?", options: ["Do not trust", "Trust"] },
		keys: [],
		abort: true,
		expected: undefined,
	},
	{
		name: "an input whose asker stops waiting",
		request: { kind: "input", title: "Input aborted?" },
		keys: [],
		abort: true,
		expected: undefined,
	},
];
