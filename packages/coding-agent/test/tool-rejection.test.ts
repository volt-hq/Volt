import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { PlanConflictError } from "../src/core/planning.ts";
import {
	isCorrectableRejection,
	TOOL_REJECTIONS_SHOWN_FROM,
	ToolRejectionError,
	toolRejectionOf,
} from "../src/core/tool-rejection.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { HOST_UI_POLICY, presentToolCall, type ToolPresentInput } from "../src/core/ui/presentation.ts";

const parameters = Type.Object({ title: Type.String() });

/** A tool that does what `behave` says on each call. */
function tool(behave: () => unknown): ToolDefinition<typeof parameters, { saved: string }> {
	return {
		name: "save_title",
		label: "save title",
		description: "Save a title",
		parameters,
		async execute(_toolCallId, params) {
			behave();
			return { content: [{ type: "text", text: "saved" }], details: { saved: params.title } };
		},
	};
}

function failed(details: unknown, text = "title must be at most 80 characters"): ToolPresentInput {
	return {
		args: { title: "x" },
		argsComplete: true,
		state: "done",
		result: { content: [{ type: "text", text }], details, isError: true, partial: false },
		cwd: process.cwd(),
	};
}

describe("tool rejections", () => {
	it("ends a rejected call as an error result that counts the rejections in a row", async () => {
		let behave: () => unknown = () => {
			throw new ToolRejectionError("title must be at most 80 characters; shorten it");
		};
		const wrapped = wrapToolDefinition(tool(() => behave()));
		const call = () => wrapped.execute("call", { title: "A title" });

		expect(await call()).toEqual({
			content: [{ type: "text", text: "title must be at most 80 characters; shorten it" }],
			details: { rejection: { consecutive: 1 } },
			isError: true,
		});
		expect((await call()).details).toEqual({ rejection: { consecutive: 2 } });

		// A failure the agent cannot correct is thrown as before and is not a rejection.
		behave = () => {
			throw new Error("disk full");
		};
		await expect(call()).rejects.toThrow("disk full");
		behave = () => {
			throw new PlanConflictError("stale_revision", { id: "plan", revision: 2, phase: "active" });
		};
		// A subclass is a rejection too, and continues the count.
		expect(await call()).toMatchObject({ details: { rejection: { consecutive: 3 } }, isError: true });

		// A call the tool finishes starts the count again.
		behave = () => undefined;
		expect(await call()).toEqual({ content: [{ type: "text", text: "saved" }], details: { saved: "A title" } });
		behave = () => {
			// An extension's own copy of the module has another class; the mark decides.
			throw Object.assign(new Error("try again"), { toolRejection: true });
		};
		expect(await call()).toEqual({
			content: [{ type: "text", text: "try again" }],
			details: { rejection: { consecutive: 1 } },
			isError: true,
		});
	});

	it("counts each tool's rejections on their own", async () => {
		const reject = () => {
			throw new ToolRejectionError("no");
		};
		const first = wrapToolDefinition(tool(reject));
		const second = wrapToolDefinition(tool(reject));
		await first.execute("a", { title: "t" });
		await first.execute("b", { title: "t" });
		expect((await second.execute("c", { title: "t" })).details).toEqual({ rejection: { consecutive: 1 } });
	});

	it("reads only details that are exactly a rejection's", () => {
		expect(toolRejectionOf({ rejection: { consecutive: 2 } })).toEqual({ consecutive: 2 });
		for (const details of [
			undefined,
			null,
			{},
			[],
			{ rejection: true },
			{ rejection: { consecutive: 0 } },
			{ rejection: { consecutive: 1.5 } },
			{ rejection: { consecutive: "1" } },
			{ rejection: { consecutive: 1 }, saved: "x" },
		]) {
			expect(toolRejectionOf(details)).toBeUndefined();
			expect(isCorrectableRejection(details)).toBe(false);
		}
		expect(isCorrectableRejection({ rejection: { consecutive: TOOL_REJECTIONS_SHOWN_FROM - 1 } })).toBe(true);
		expect(isCorrectableRejection({ rejection: { consecutive: TOOL_REJECTIONS_SHOWN_FROM } })).toBe(false);
	});

	it("hides a rejected call until the tool has rejected three in a row, whatever its presenter returns", () => {
		const presenter = {
			present: () => ({ title: "save title", summary: [{ type: "text" as const, text: "shown by the presenter" }] }),
			policy: HOST_UI_POLICY,
		};
		for (const resolved of [presenter, undefined]) {
			const present = (input: ToolPresentInput) => presentToolCall(resolved, "save_title", input, 64 * 1024);
			expect(present(failed({ rejection: { consecutive: 1 } })).hidden).toBe(true);
			expect(present(failed({ rejection: { consecutive: 2 } })).hidden).toBe(true);
			// From the third in a row, the call shows as any failed call does.
			const third = present(failed({ rejection: { consecutive: 3 } }));
			expect(third.hidden).toBeUndefined();
			expect(JSON.stringify(third)).toContain(resolved ? "shown by the presenter" : "title must be at most 80");
			// Other failures, and calls that did not fail, always show.
			expect(present(failed({})).hidden).toBeUndefined();
			expect(present(failed({ saved: "x" })).hidden).toBeUndefined();
			const succeeded = failed({ rejection: { consecutive: 1 } });
			expect(present({ ...succeeded, result: { ...succeeded.result!, isError: false } }).hidden).toBeUndefined();
			expect(present({ ...succeeded, state: "running" }).hidden).toBeUndefined();
		}
	});
});
