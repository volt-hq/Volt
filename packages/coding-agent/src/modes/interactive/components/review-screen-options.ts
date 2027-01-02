/**
 * The options of a new review, from the host's declarations alone: the engines a target can run on, the fields of
 * the options form, and what a start sends for a target and the form's values. Nothing here reads the host.
 */

import type { RpcCatalogModel, RpcReviewEngine } from "@hansjm10/volt-protocol";
import type { FormField, FormValues } from "@hansjm10/volt-tui";
import {
	formatIntentCommand,
	type IntentCommand,
	type IntentCommandInput,
	type IntentCommandValue,
	intentCommandForm,
	intentCommandFormInput,
} from "../../../client/intent-command.ts";
import {
	findReviewEngine,
	type ReviewEngineStart,
	reviewEngineInput,
	reviewEngineModelFields,
	reviewEngineParameterNames,
	reviewEngineWord,
	STANDARD_ENGINE_WORD,
	withReviewEngine,
	withReviewEngines,
} from "../../../client/review-engine-command.ts";
import { formField } from "../ui-node/registry.ts";
import { sanitizeTerminalText } from "./dialog-chrome.ts";
import type { ReviewTargetChoice } from "./review-screen-views.ts";

export type ReviewEngineChoice = RpcReviewEngine | typeof STANDARD_ENGINE_WORD;

/** What the options of a review are built from. */
export interface ReviewOptionsSource {
	/** `/review`'s grammar as the host declares it. */
	readonly command: IntentCommand;
	readonly engines: readonly RpcReviewEngine[];
	/** The host's models, for an engine option that names one. Without any, such an option is text. */
	readonly models: readonly RpcCatalogModel[];
}

/** The form field that chooses the engine. Its value is an engine's key. */
export const REVIEW_ENGINE_FIELD = "engine";

/** The options of the review itself that a start remembers for the next one; an engine's own are all remembered. */
const REMEMBERED_REVIEW_OPTIONS: readonly string[] = ["effort", "includeOptional", "scopeMode"];

/** What an engine's remembered options are kept under, and its value in the form: `standard`, or the engine's id. */
export function reviewEngineKey(engine: ReviewEngineChoice): string {
	return engine === STANDARD_ENGINE_WORD ? STANDARD_ENGINE_WORD : engine.id;
}

/** The engines the host offers for reviews of `target`, besides the standard one. */
export function reviewEnginesFor(engines: readonly RpcReviewEngine[], target: string): RpcReviewEngine[] {
	return engines.filter((engine) => engine.targets.some((kind) => kind === target));
}

/**
 * The engine `word` chooses for a review of `target`: an engine by its key, its word or its id when the host offers
 * it for that target, and the standard engine otherwise.
 */
export function resolveReviewEngine(
	engines: readonly RpcReviewEngine[],
	target: string,
	word: string | undefined,
): ReviewEngineChoice {
	const found = word === undefined ? undefined : findReviewEngine(word, engines);
	if (found === undefined || found === STANDARD_ENGINE_WORD) return STANDARD_ENGINE_WORD;
	return found.targets.some((kind) => kind === target) ? found : STANDARD_ENGINE_WORD;
}

/** The grammar of a review on `engine`: the engines after `--engine`, and the engine's own options as flags and fields. */
function optionsCommand(source: ReviewOptionsSource, engine: ReviewEngineChoice): IntentCommand {
	const offered = withReviewEngines(source.command, source.engines);
	return engine === STANDARD_ENGINE_WORD ? offered : withReviewEngine(offered, engine, { inForm: true });
}

function sanitizeFormField(field: FormField): FormField {
	const label = sanitizeTerminalText(field.label);
	const description =
		typeof field.description === "string"
			? sanitizeTerminalText(field.description)
			: field.description?.map((span) => ({ ...span, text: sanitizeTerminalText(span.text) }));
	const base = { ...field, label, ...(description === undefined ? {} : { description }) };
	if (base.kind === "enum") {
		return {
			...base,
			options: base.options.map((option) => ({
				...option,
				label: sanitizeTerminalText(option.label ?? option.value),
			})),
		};
	}
	if (base.kind === "string") {
		return {
			...base,
			...(base.placeholder === undefined ? {} : { placeholder: sanitizeTerminalText(base.placeholder) }),
			...(base.value === undefined ? {} : { value: sanitizeTerminalText(base.value) }),
		};
	}
	return base;
}

/**
 * The fields of the options form for a review of `target` on `engine`: the engine, when the host offers one for
 * the target; the review's own options; then the engine's. Each starts at its value in `remembered` when that
 * still fits the field, else at its default.
 */
export function reviewOptionFields(options: {
	readonly source: ReviewOptionsSource;
	readonly target: string;
	readonly engine: ReviewEngineChoice;
	readonly remembered: Readonly<Record<string, IntentCommandValue>>;
}): FormField[] {
	const { source, engine } = options;
	const declared = intentCommandForm(optionsCommand(source, engine), options.remembered);
	const fields = engine === STANDARD_ENGINE_WORD ? declared : reviewEngineModelFields(declared, engine, source.models);
	const offered = reviewEnginesFor(source.engines, options.target);
	return [
		...(offered.length === 0
			? []
			: [
					{
						kind: "enum",
						id: REVIEW_ENGINE_FIELD,
						label: "Engine",
						description:
							engine === STANDARD_ENGINE_WORD
								? "The built-in review."
								: sanitizeTerminalText(
										`${engine.description}${engine.cost === undefined ? "" : ` ${engine.cost}`}`,
									),
						options: [
							{ value: STANDARD_ENGINE_WORD, label: "Standard" },
							...offered.map((candidate) => ({
								value: candidate.id,
								label: sanitizeTerminalText(candidate.label),
							})),
						],
						value: reviewEngineKey(engine),
					} satisfies FormField,
				]),
		...fields.map((field) => sanitizeFormField(formField(field))),
	];
}

/** What a target asks the user to choose, as chosen so far. */
export interface ReviewTargetValues {
	readonly base?: string;
	readonly number?: string;
	readonly ref?: string;
	/** The current branch's pull request, which its review is pinned to. */
	readonly currentPullRequestUrl?: string;
}

/** The review input's own fields for `choice`: its target, and the parameter chosen for it. */
export function reviewTargetInput(choice: ReviewTargetChoice, values: ReviewTargetValues): IntentCommandInput {
	const field = choice.parameter?.field;
	const value = field === undefined ? undefined : values[field]?.trim();
	return {
		target: choice.target,
		...(choice.id === "current_pr" && values.currentPullRequestUrl ? { url: values.currentPullRequestUrl } : {}),
		...(field !== undefined && value ? { [field]: value } : {}),
	};
}

export interface ReviewStartPlan {
	/** What the host's `review` intent takes. */
	readonly start: ReviewEngineStart;
	/** What to type after `/review` for the same review. */
	readonly command: string;
	/** The options the next form for this engine opens with. */
	readonly remembered: Record<string, IntentCommandValue>;
}

/**
 * The review that `target` and the form's `values` describe, on `engine`. Only options that are set and differ
 * from their default are sent, so the host applies its own defaults to the rest.
 */
export function reviewStartPlan(options: {
	readonly source: ReviewOptionsSource;
	readonly engine: ReviewEngineChoice;
	readonly target: IntentCommandInput;
	readonly values: FormValues;
}): ReviewStartPlan {
	const { source, engine } = options;
	const command = optionsCommand(source, engine);
	const given: Record<string, IntentCommandValue> = {};
	for (const [name, value] of Object.entries(options.values)) {
		if (value !== undefined && name !== REVIEW_ENGINE_FIELD) given[name] = value;
	}
	const answered = intentCommandFormInput(command, given);
	const input: IntentCommandInput = {
		...options.target,
		...answered,
		...(engine === STANDARD_ENGINE_WORD ? {} : { engine: reviewEngineWord(engine, source.engines) }),
	};
	const kept = new Set([
		...REMEMBERED_REVIEW_OPTIONS,
		...(engine === STANDARD_ENGINE_WORD ? [] : reviewEngineParameterNames(engine)),
	]);
	return {
		start: reviewEngineInput(input, engine),
		command: formatIntentCommand(command, input),
		remembered: Object.fromEntries(Object.entries(answered).filter(([name]) => kept.has(name))),
	};
}
