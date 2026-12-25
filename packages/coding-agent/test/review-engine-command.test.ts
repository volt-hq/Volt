/**
 * `/review --engine <name>`: the engines a client offers after `--engine`, the engine's own options as flags once
 * the line names it, and the split of a parsed line into what the host's `review` intent takes.
 */

import { type ExtensionSettings, INTENT_SCHEMAS, type RpcReviewEngine } from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import {
	completeIntentCommand,
	formatIntentCommand,
	type IntentCommand,
	intentCommandForm,
	intentCommandUsage,
	parseIntentCommand,
	readCommandHints,
} from "../src/client/intent-command.ts";
import {
	findReviewEngine,
	modelFieldOptions,
	reviewEngineInput,
	reviewEngineModelFields,
	reviewEngineParameterNames,
	reviewEngineWord,
	reviewEngineWords,
	withReviewEngine,
	withReviewEngines,
} from "../src/client/review-engine-command.ts";

function engine(extension: string, name: string, overrides: Partial<RpcReviewEngine> = {}): RpcReviewEngine {
	return {
		id: `ext:${extension}/${name}`,
		name,
		extension,
		label: name[0]?.toUpperCase() + name.slice(1),
		description: `The ${name} engine.`,
		targets: ["uncommitted", "branch"],
		remoteSafe: false,
		...overrides,
	};
}

const swarm = engine("swarm-review", "swarm", {
	cost: "Much slower than standard.",
	parameters: {
		type: "object",
		properties: {
			workers: {
				type: "integer",
				title: "Workers",
				description: "Reviewers to run.",
				minimum: 1,
				maximum: 32,
				default: 30,
			},
			waveSize: { type: "integer", minimum: 1, maximum: 32 },
			model: { type: "string", maxLength: 100, format: "model" },
			thinking: { type: "string", enum: ["low", "high"], default: "high" },
			exec: { type: "boolean", default: false },
		},
	},
	localOnly: ["exec"],
});
const deep = engine("other", "deep");

function reviewCommand(): IntentCommand {
	const command = readCommandHints(
		JSON.parse(JSON.stringify(INTENT_SCHEMAS.review.input)) as Record<string, unknown>,
		{
			name: "review",
		},
	);
	if (!command) throw new Error("The review intent declares no command");
	return command;
}

const base = reviewCommand();

describe("naming an engine", () => {
	it("says its name when no other engine has it, else its id, and never lets an engine shadow standard", () => {
		const clash = engine("third", "deep");
		const shadow = engine("fourth", "standard");
		const all = [swarm, deep, clash, shadow];
		expect(reviewEngineWord(swarm, all)).toBe("swarm");
		expect(reviewEngineWord(deep, all)).toBe("ext:other/deep");
		expect(reviewEngineWord(clash, all)).toBe("ext:third/deep");
		expect(reviewEngineWord(shadow, all)).toBe("ext:fourth/standard");
		expect(reviewEngineWords([swarm, deep])).toEqual(["standard", "swarm", "deep"]);
	});

	it("finds the engine a word chooses, by its word or its id", () => {
		const all = [swarm, deep];
		expect(findReviewEngine("standard", all)).toBe("standard");
		expect(findReviewEngine("swarm", all)).toBe(swarm);
		expect(findReviewEngine("ext:swarm-review/swarm", all)).toBe(swarm);
		expect(findReviewEngine("Swarm", all)).toBeUndefined();
		expect(findReviewEngine("swarm-review", all)).toBeUndefined();
		expect(findReviewEngine("nothing", all)).toBeUndefined();
		const clash = engine("third", "deep");
		// With two engines of one name, the short name no longer says which.
		expect(findReviewEngine("deep", [deep, clash])).toBeUndefined();
		expect(findReviewEngine("ext:third/deep", [deep, clash])).toBe(clash);
	});
});

describe("offering engines after --engine", () => {
	const offered = withReviewEngines(base, [swarm, deep]);
	const values = async (text: string): Promise<string[]> =>
		(await completeIntentCommand(offered, text, async () => [])).map((completion) => completion.value);

	it("completes standard and each engine, with what it costs", async () => {
		expect(await values("uncommitted --engine ")).toEqual([
			"uncommitted --engine standard",
			"uncommitted --engine swarm",
			"uncommitted --engine deep",
		]);
		expect(await values("uncommitted --engine s")).toEqual([
			"uncommitted --engine standard",
			"uncommitted --engine swarm",
		]);
		const [, swarmCompletion] = await completeIntentCommand(offered, "uncommitted --engine ", async () => []);
		// The left column is the word to type, as for standard; the label is for the running review.
		expect(swarmCompletion).toMatchObject({
			label: "swarm",
			description: "The swarm engine. Much slower than standard.",
		});
		// The engines are only suggestions: without any, nothing is offered for the value.
		expect(
			(await completeIntentCommand(withReviewEngines(base, []), "uncommitted --engine ", async () => [])).map(
				(completion) => completion.value,
			),
		).toEqual(["uncommitted --engine standard"]);
		expect(await values("uncommitted --engine=")).toEqual([]);
	});

	it("offers replay only for standard reviews, as a one-run engine parameter", async () => {
		expect(await values("pr 42 --str")).toEqual(["pr 42 --streamlined"]);
		const line = parseIntentCommand(offered, "pr 42 --streamlined --full").input!;
		expect(reviewEngineInput(line, undefined)).toEqual({
			input: { target: "pr", number: "42", scopeMode: "full" },
			engineParams: { streamlined: true },
		});
		expect(reviewEngineInput(parseIntentCommand(offered, "pr 42 --streamlined=false").input!, "standard")).toEqual({
			input: { target: "pr", number: "42" },
		});
		expect(parseIntentCommand(withReviewEngine(offered, swarm), "uncommitted --streamlined").error).toContain(
			"--streamlined",
		);
	});

	it("leaves the options form as it was", () => {
		expect(intentCommandForm(offered).map((field) => field.id)).toEqual(
			intentCommandForm(base).map((field) => field.id),
		);
		expect(intentCommandForm(offered).map((field) => field.id)).not.toContain("engine");
	});
});

describe("an engine's own flags", () => {
	const command = withReviewEngine(withReviewEngines(base, [swarm, deep]), swarm);

	it("parse beside the review's, typed by their declaration, in kebab case", () => {
		expect(
			parseIntentCommand(
				command,
				"branch main --engine swarm --workers 4 --wave-size 2 --model gpt --thinking low --exec --focus auth",
			).input,
		).toEqual({
			target: "branch",
			base: "main",
			engine: "swarm",
			workers: 4,
			waveSize: 2,
			model: "gpt",
			thinking: "low",
			exec: true,
			focus: "auth",
		});
		for (const [text, message] of [
			["uncommitted --workers 0", "--workers must be an integer from 1 to 32."],
			["uncommitted --workers many", "--workers must be an integer from 1 to 32."],
			["uncommitted --thinking max", "--thinking must be low or high."],
			["uncommitted --model", "--model needs a value."],
			["uncommitted --colour red", 'Unknown or misplaced argument "--colour".'],
		] as const) {
			expect(parseIntentCommand(command, text).error, text).toContain(message);
		}
	});

	it("take any string for an option marked as a model, such as a bare id", () => {
		const marked = engine("swarm-review", "swarm", {
			parameters: { type: "object", properties: { workerModel: { type: "string", format: "model" } } },
		});
		expect(
			parseIntentCommand(withReviewEngine(base, marked), "uncommitted --engine swarm --worker-model gpt-6-luna")
				.input,
		).toEqual({ target: "uncommitted", engine: "swarm", workerModel: "gpt-6-luna" });
	});

	it("are not flags until the line names the engine", () => {
		expect(parseIntentCommand(withReviewEngines(base, [swarm]), "uncommitted --workers 4").error).toContain(
			'Unknown or misplaced argument "--workers".',
		);
	});

	it("show in the usage line, in completions, and in the equivalent command", async () => {
		expect(intentCommandUsage(command)).toContain(
			"[--engine <engine>] [--workers <n>] [--wave-size <n>] [--model <model>] [--thinking low|high] [--exec]",
		);
		const values = async (text: string): Promise<string[]> =>
			(await completeIntentCommand(command, text, async () => [])).map((completion) => completion.value);
		expect(await values("uncommitted --engine swarm --w")).toEqual([
			"uncommitted --engine swarm --workers",
			"uncommitted --engine swarm --wave-size",
		]);
		expect(await values("uncommitted --engine swarm --thinking ")).toEqual([
			"uncommitted --engine swarm --thinking low",
			"uncommitted --engine swarm --thinking high",
		]);
		const [workers] = await completeIntentCommand(command, "uncommitted --engine swarm --wo", async () => []);
		expect(workers?.description).toBe("Reviewers to run.");
		// Only what differs from a default is written.
		expect(
			formatIntentCommand(command, {
				target: "branch",
				base: "main",
				engine: "swarm",
				workers: 30,
				thinking: "low",
				exec: false,
			}),
		).toBe("branch main --engine swarm --thinking low");
		expect(formatIntentCommand(command, { target: "uncommitted", engine: "swarm", workers: 4, exec: true })).toBe(
			"uncommitted --engine swarm --workers 4 --exec",
		);
	});

	it("never replace one of the review's own flags", () => {
		const shadowing = engine("bad", "shadow", {
			parameters: {
				type: "object",
				properties: { focus: { type: "string", default: "mine" }, extra: { type: "boolean" } },
			},
		});
		const derived = withReviewEngine(base, shadowing);
		expect(derived.flags.get("focus")?.field.default).toBeUndefined();
		expect(derived.flags.has("extra")).toBe(true);
	});

	it("keep the engine's declared order", () => {
		expect(reviewEngineParameterNames(swarm)).toEqual(["workers", "waveSize", "model", "thinking", "exec"]);
		expect(reviewEngineParameterNames(deep)).toEqual([]);
	});
});

describe("a model field's entries", () => {
	const models = [
		{ provider: "faux", id: "one" },
		{ provider: "faux", id: "two" },
	];
	const listed = [{ value: "faux/one" }, { value: "faux/two" }];

	/** The options form's fields for `parameters`, opened with `remembered`, once the host's `models` are read. */
	function engineFields(
		parameters: Omit<ExtensionSettings, "type">,
		remembered: Record<string, string> = {},
		available = models,
	) {
		const marked = engine("swarm-review", "swarm", { parameters: { type: "object", ...parameters } });
		const names = new Set(Object.keys(parameters.properties));
		const form = intentCommandForm(withReviewEngine(base, marked, { inForm: true }), remembered);
		return reviewEngineModelFields(form, marked, available).filter((field) => names.has(field.id));
	}

	it("are the first one, each kept value the list does not have, once, then every model", () => {
		// The built-in review marks every kept value, a bare id too.
		const unavailable = (value: string) => `${value} (unavailable)`;
		const first = { value: "session", label: "Session model" };
		expect(modelFieldOptions(models, ["one"], unavailable, first)).toEqual([
			first,
			{ value: "one", label: "one (unavailable)" },
			...listed,
		]);
		expect(modelFieldOptions(models, ["faux/two"], unavailable, first)).toEqual([first, ...listed]);
		expect(modelFieldOptions(models, ["gone", "", "gone", "other"], unavailable)).toEqual([
			{ value: "gone", label: "gone (unavailable)" },
			{ value: "other", label: "other (unavailable)" },
			...listed,
		]);
	});

	it("start with Default for an engine's option that may be left out, and at it until one is remembered", () => {
		const properties = {
			workerModel: { type: "string", title: "Worker model", description: "Reviews.", format: "model" },
		} as const;
		const field = {
			kind: "enum",
			id: "workerModel",
			label: "Worker model",
			description: "Reviews.",
			options: [{ value: "", label: "Default" }, ...listed],
		};
		expect(engineFields({ properties })).toEqual([{ ...field, value: "" }]);
		expect(engineFields({ properties }, { workerModel: "faux/two" })).toEqual([{ ...field, value: "faux/two" }]);
		// An empty default is none.
		expect(engineFields({ properties: { workerModel: { ...properties.workerModel, default: "" } } })).toEqual([
			{ ...field, value: "" },
		]);
	});

	it("have no Default for an option with a default, which stays in the list beside a remembered model", () => {
		const properties = { workerModel: { type: "string", format: "model", default: "one" } } as const;
		const field = { kind: "enum", id: "workerModel", label: "workerModel" };
		expect(engineFields({ properties })).toEqual([
			{ ...field, options: [{ value: "one", label: "one" }, ...listed], value: "one" },
		]);
		expect(engineFields({ properties }, { workerModel: "gone/model" })).toEqual([
			{
				...field,
				options: [
					{ value: "gone/model", label: "gone/model (unavailable)" },
					{ value: "one", label: "one" },
					...listed,
				],
				value: "gone/model",
			},
		]);
	});

	it("have no Default for a required option, which starts empty and leaves the refusal to the host", () => {
		const parameters = {
			properties: { workerModel: { type: "string", format: "model" } },
			required: ["workerModel"],
		} satisfies Omit<ExtensionSettings, "type">;
		expect(engineFields(parameters)).toEqual([
			{ kind: "enum", id: "workerModel", label: "workerModel", options: listed },
		]);
	});

	it("mark a kept value unavailable only when no model has it as its reference or bare id, in any case", () => {
		const properties = { workerModel: { type: "string", format: "model" } } as const;
		for (const [value, label] of [
			["two", "two"],
			["TWO", "TWO"],
			["Faux/One", "Faux/One"],
			["other/two", "other/two (unavailable)"],
			["tw", "tw (unavailable)"],
		] as const) {
			const [field] = engineFields({ properties }, { workerModel: value });
			expect(field, value).toMatchObject({ value, options: [{ value: "" }, { value, label }, ...listed] });
		}
	});

	it("leave the other fields as they are, and every field when there are no models", () => {
		const properties = {
			workerModel: { type: "string", format: "model", maxLength: 100 },
			note: { type: "string", maxLength: 100 },
			thinking: { type: "string", enum: ["low", "high"] },
		} as const satisfies ExtensionSettings["properties"];
		const note = { kind: "string", id: "note", label: "note", maxLength: 100 };
		const thinking = {
			kind: "enum",
			id: "thinking",
			label: "thinking",
			options: [{ value: "low" }, { value: "high" }],
		};
		expect(engineFields({ properties })).toEqual([expect.objectContaining({ kind: "enum" }), note, thinking]);
		expect(engineFields({ properties }, { workerModel: "two" }, [])).toEqual([
			{ kind: "string", id: "workerModel", label: "workerModel", value: "two", maxLength: 100 },
			note,
			thinking,
		]);
	});
});

describe("what the host's review intent takes", () => {
	it("splits a parsed line into the review's fields, the engine's id, and the engine's options", () => {
		const line = {
			target: "branch",
			base: "main",
			engine: "swarm",
			focus: "auth",
			workers: 4,
			waveSize: 2,
			exec: true,
		};
		expect(reviewEngineInput(line, swarm)).toEqual({
			input: { target: "branch", base: "main", focus: "auth", engine: "ext:swarm-review/swarm" },
			engineParams: { workers: 4, waveSize: 2, exec: true },
		});
		// An engine with no options gets none, and standard is no engine at all.
		expect(reviewEngineInput({ target: "uncommitted", engine: "deep" }, deep)).toEqual({
			input: { target: "uncommitted", engine: "ext:other/deep" },
		});
		expect(reviewEngineInput({ target: "uncommitted", engine: "standard", focus: "x" }, "standard")).toEqual({
			input: { target: "uncommitted", focus: "x" },
		});
		expect(reviewEngineInput({ target: "uncommitted", focus: "x" }, undefined)).toEqual({
			input: { target: "uncommitted", focus: "x" },
		});
	});
});
