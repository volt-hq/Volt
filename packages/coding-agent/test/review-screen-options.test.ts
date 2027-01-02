/**
 * The options of a new review (`components/review-screen-options.ts`), against the real `review` grammar: the
 * engines a target can run on, the fields of the options form, and what a start sends.
 */

import type { RpcCatalogModel, RpcReviewEngine } from "@hansjm10/volt-protocol";
import { describe, expect, test } from "vitest";
import {
	REVIEW_ENGINE_FIELD,
	type ReviewOptionsSource,
	resolveReviewEngine,
	reviewEngineKey,
	reviewEnginesFor,
	reviewOptionFields,
	reviewStartPlan,
	reviewTargetInput,
} from "../src/modes/interactive/components/review-screen-options.ts";
import { REVIEW_TARGETS, type ReviewTargetId } from "../src/modes/interactive/components/review-screen-views.ts";
import { reviewCommand } from "./review-screen-fixtures.ts";

const swarm: RpcReviewEngine = {
	id: "ext:swarm-review/swarm",
	name: "swarm",
	extension: "swarm-review",
	label: "Swarm",
	description: "Many reviewers in waves.",
	cost: "Much slower than standard.",
	targets: ["uncommitted", "branch"],
	remoteSafe: false,
	parameters: {
		type: "object",
		properties: {
			workers: { type: "integer", title: "Workers", minimum: 1, maximum: 32, default: 30 },
			model: { type: "string", title: "Worker model", maxLength: 100, format: "model" },
		},
	},
};
const deep: RpcReviewEngine = {
	id: "ext:other/deep",
	name: "deep",
	extension: "other",
	label: "Deep",
	description: "One slow pass.",
	targets: ["pr"],
	remoteSafe: false,
};
const models = [
	{ provider: "anthropic", id: "claude-opus" },
	{ provider: "openai", id: "gpt" },
] as RpcCatalogModel[];

const source = (overrides: Partial<ReviewOptionsSource> = {}): ReviewOptionsSource => ({
	command: reviewCommand(),
	engines: [swarm, deep],
	models: [],
	...overrides,
});
const target = (id: ReviewTargetId) => REVIEW_TARGETS.find((choice) => choice.id === id)!;

describe("the engine of a new review", () => {
	test("is one the host offers for the target", () => {
		expect(reviewEnginesFor([swarm, deep], "branch")).toEqual([swarm]);
		expect(reviewEnginesFor([swarm, deep], "pr")).toEqual([deep]);
		expect(reviewEnginesFor([swarm, deep], "commit")).toEqual([]);
	});

	test("is chosen by its key, its word or its id, and is the standard one for a target it cannot review", () => {
		const engines = [swarm, deep];
		expect(resolveReviewEngine(engines, "branch", "swarm")).toBe(swarm);
		expect(resolveReviewEngine(engines, "branch", swarm.id)).toBe(swarm);
		expect(resolveReviewEngine(engines, "branch", reviewEngineKey(swarm))).toBe(swarm);
		expect(resolveReviewEngine(engines, "pr", "swarm")).toBe("standard");
		expect(resolveReviewEngine(engines, "branch", "standard")).toBe("standard");
		expect(resolveReviewEngine(engines, "branch", "gone")).toBe("standard");
		expect(resolveReviewEngine(engines, "branch", undefined)).toBe("standard");
		expect(reviewEngineKey("standard")).toBe("standard");
		expect(reviewEngineKey(swarm)).toBe("ext:swarm-review/swarm");
	});
});

describe("the options form", () => {
	const ids = (fields: readonly { id: string }[]): string[] => fields.map((field) => field.id);

	test("has the options the host declares, and no engine where the host offers none for the target", () => {
		const fields = reviewOptionFields({ source: source(), target: "commit", engine: "standard", remembered: {} });
		expect(ids(fields)).toEqual(["focus", "scope", "effort", "includeOptional", "scopeMode"]);
		expect(fields.map((field) => [field.kind, field.value])).toEqual([
			["string", undefined],
			["string", undefined],
			["enum", "standard"],
			["boolean", true],
			["enum", "incremental"],
		]);
		// The review and verifier models are settings, not options of one review.
		expect(fields.map((field) => field.label).join(" ")).not.toMatch(/model/i);
	});

	test("starts with the engine, among those the target can run on", () => {
		const [engine, ...rest] = reviewOptionFields({
			source: source(),
			target: "branch",
			engine: "standard",
			remembered: {},
		});
		expect(engine).toEqual({
			kind: "enum",
			id: REVIEW_ENGINE_FIELD,
			label: "Engine",
			description: "The built-in review.",
			options: [
				{ value: "standard", label: "Standard" },
				{ value: "ext:swarm-review/swarm", label: "Swarm" },
			],
			value: "standard",
		});
		expect(ids(rest)).toEqual(["focus", "scope", "effort", "includeOptional", "scopeMode"]);
	});

	test("adds the chosen engine's own options after the review's, and says what the engine costs", () => {
		const fields = reviewOptionFields({ source: source(), target: "branch", engine: swarm, remembered: {} });
		expect(ids(fields)).toEqual([
			"engine",
			"focus",
			"scope",
			"effort",
			"includeOptional",
			"scopeMode",
			"workers",
			"model",
		]);
		expect(fields[0]).toMatchObject({
			value: "ext:swarm-review/swarm",
			description: "Many reviewers in waves. Much slower than standard.",
		});
		expect(fields.find((field) => field.id === "workers")).toMatchObject({
			kind: "integer",
			label: "Workers",
			value: 30,
			min: 1,
			max: 32,
		});
		// Without the host's models, an option that names one is text.
		expect(fields.find((field) => field.id === "model")).toMatchObject({ kind: "string", label: "Worker model" });
	});

	test("lists the host's models for an engine option that names one", () => {
		const fields = reviewOptionFields({
			source: source({ models }),
			target: "branch",
			engine: swarm,
			remembered: {},
		});
		expect(fields.find((field) => field.id === "model")).toMatchObject({
			kind: "enum",
			options: [{ value: "", label: "Default" }, { value: "anthropic/claude-opus" }, { value: "openai/gpt" }],
			value: "",
		});
	});

	test("opens with the options last started, where they still fit the field", () => {
		const fields = reviewOptionFields({
			source: source(),
			target: "branch",
			engine: swarm,
			remembered: { effort: "high", includeOptional: false, scopeMode: "bogus", workers: 12 },
		});
		const value = (id: string) => fields.find((field) => field.id === id)?.value;
		expect([value("effort"), value("includeOptional"), value("scopeMode"), value("workers")]).toEqual([
			"high",
			false,
			"incremental",
			12,
		]);
	});
});

describe("a target's input", () => {
	test("is its target and the parameter chosen for it", () => {
		const values = { base: " main ", number: "2180", ref: "adbf44d", currentPullRequestUrl: "https://host/pr/7" };
		expect(reviewTargetInput(target("branch"), values)).toEqual({ target: "branch", base: "main" });
		expect(reviewTargetInput(target("branch_uncommitted"), values)).toEqual({
			target: "branch_uncommitted",
			base: "main",
		});
		expect(reviewTargetInput(target("uncommitted"), values)).toEqual({ target: "uncommitted" });
		expect(reviewTargetInput(target("pr"), values)).toEqual({ target: "pr", number: "2180" });
		expect(reviewTargetInput(target("commit"), values)).toEqual({ target: "commit", ref: "adbf44d" });
		// The branch's own pull request is pinned by its URL, whatever number was typed for another.
		expect(reviewTargetInput(target("current_pr"), values)).toEqual({ target: "pr", url: "https://host/pr/7" });
	});

	test("leaves out a parameter that is not chosen, so the host decides", () => {
		expect(reviewTargetInput(target("branch"), {})).toEqual({ target: "branch" });
		expect(reviewTargetInput(target("pr"), { number: "  " })).toEqual({ target: "pr" });
		expect(reviewTargetInput(target("current_pr"), {})).toEqual({ target: "pr" });
	});
});

describe("what a start sends", () => {
	const defaults = { focus: "", scope: "", effort: "standard", includeOptional: true, scopeMode: "incremental" };

	test("is only the target when every option is at its default", () => {
		expect(
			reviewStartPlan({ source: source(), engine: "standard", target: { target: "uncommitted" }, values: defaults }),
		).toEqual({ start: { input: { target: "uncommitted" } }, command: "uncommitted", remembered: {} });
	});

	test("is the options that changed, as the command line would give them", () => {
		const plan = reviewStartPlan({
			source: source(),
			engine: "standard",
			target: { target: "branch", base: "main" },
			values: { ...defaults, focus: "auth", scope: "src, test", effort: "high", includeOptional: false },
		});
		expect(plan.start).toEqual({
			input: {
				target: "branch",
				base: "main",
				focus: "auth",
				scope: "src,test",
				effort: "high",
				includeOptional: false,
			},
		});
		expect(plan.command).toBe("branch main --focus auth --scope src,test --effort high --include-optional=false");
		// The focus and the scope are of one review; the rest opens the next form.
		expect(plan.remembered).toEqual({ effort: "high", includeOptional: false });
	});

	test("names the engine by its id and gives the engine its own options", () => {
		const plan = reviewStartPlan({
			source: source(),
			engine: swarm,
			target: { target: "branch" },
			values: { ...defaults, [REVIEW_ENGINE_FIELD]: swarm.id, scopeMode: "full", workers: 12, model: "openai/gpt" },
		});
		expect(plan.start).toEqual({
			input: { target: "branch", scopeMode: "full", engine: "ext:swarm-review/swarm" },
			engineParams: { workers: 12, model: "openai/gpt" },
		});
		expect(plan.command).toBe("branch --full --engine swarm --workers 12 --model openai/gpt");
		expect(plan.remembered).toEqual({ scopeMode: "full", workers: 12, model: "openai/gpt" });
	});

	test("leaves an engine option at its default out, and an unset one", () => {
		const plan = reviewStartPlan({
			source: source(),
			engine: swarm,
			target: { target: "uncommitted" },
			values: { ...defaults, workers: 30, model: "" },
		});
		expect(plan.start).toEqual({ input: { target: "uncommitted", engine: "ext:swarm-review/swarm" } });
		expect(plan.command).toBe("uncommitted --engine swarm");
	});

	test("pins the branch's pull request by a URL the command line has no word for", () => {
		const plan = reviewStartPlan({
			source: source(),
			engine: "standard",
			target: { target: "pr", url: "https://host/pr/7" },
			values: defaults,
		});
		expect(plan.start).toEqual({ input: { target: "pr", url: "https://host/pr/7" } });
		expect(plan.command).toBe("pr");
	});

	test("sanitizes extension engine metadata and string field defaults/remembered values", () => {
		const hostileEngine = {
			...swarm,
			label: "Swarm\x1b]52;c;evil\x07\u202e",
			description: "Multi-agent\x1b[2J\u202e",
			cost: "High\x1b[31m\u202e",
			parameters: {
				type: "object" as const,
				properties: {
					prompt: {
						type: "string" as const,
						description: "Focus\u202e\x1b[2J",
						default: "default\x1b]52;c;x\x07\u202e",
					},
				},
			},
		};
		const fields = reviewOptionFields({
			source: { ...source(), engines: [hostileEngine] },
			target: "branch",
			engine: hostileEngine,
			remembered: { focus: "saved\x1b]52;c;y\x07\u202e" },
		});
		const serialized = JSON.stringify(fields);
		expect(serialized).not.toContain("\x1b");
		expect(serialized).not.toContain("\u202e");
		expect(fields.find((field) => field.id === "focus")?.value).toBe("saved");
		expect(fields.find((field) => field.id === "prompt")?.value).toBe("default");
	});
});
