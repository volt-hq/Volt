import { validateToolArguments } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import { withBackgroundJobs } from "../src/core/tools/background.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import type { JobSummary } from "../src/core/tools/jobs.ts";

type Parameters = ReturnType<typeof createBashToolDefinition>["parameters"];

/** The validation error for `args`, or undefined when they pass. */
function rejection(parameters: Parameters, args: Record<string, string | boolean>): string | undefined {
	try {
		validateToolArguments(
			{ name: "bash", description: "", parameters },
			{ type: "toolCall", id: "call", name: "bash", arguments: args },
		);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** The schema as providers receive it. */
function wire(parameters: Parameters): { required: string[]; properties: { description: { description: string } } } {
	return JSON.parse(JSON.stringify(parameters));
}

describe("bash description requirement", () => {
	it("requires a description by default, in the schema the model sees and in validation", () => {
		const bash = createBashToolDefinition(process.cwd());
		const schema = wire(bash.parameters);
		expect(schema.required).toEqual(["command", "description"]);
		expect(schema.properties.description.description).not.toContain("Omit it");
		expect(rejection(bash.parameters, { command: "ls" })).toContain("description");
		expect(rejection(bash.parameters, { command: "ls", description: "List the files" })).toBeUndefined();
		expect(bash.promptGuidelines?.join("\n")).toContain("Give every bash call a short description");
	});

	it("leaves the description optional when requireDescription is false", () => {
		const bash = createBashToolDefinition(process.cwd(), { requireDescription: false });
		const schema = wire(bash.parameters);
		expect(schema.required).toEqual(["command"]);
		expect(schema.properties.description.description).toContain("Omit it for commands whose purpose is obvious");
		expect(rejection(bash.parameters, { command: "ls" })).toBeUndefined();
		expect(bash.promptGuidelines?.join("\n")).toContain("when the command's purpose is not obvious");
	});

	it("keeps the requirement when bash can start background jobs", () => {
		const start = (): Promise<JobSummary> => Promise.reject(new Error("Not started"));
		const required = withBackgroundJobs(createBashToolDefinition(process.cwd()), { start }).parameters;
		expect(rejection(required, { command: "npm test", background: true })).toContain("description");
		const optional = withBackgroundJobs(createBashToolDefinition(process.cwd(), { requireDescription: false }), {
			start,
		}).parameters;
		expect(rejection(optional, { command: "npm test", background: true })).toBeUndefined();
	});
});
