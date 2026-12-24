/**
 * The swarm review engine: run the same code review many times with an inexpensive model in waves, cluster the
 * combined claims by root cause, and have two independent verifiers confirm or reject each cluster.
 *
 * Every worker is an independent review of the whole change: each gets the same prompt, pages what of the diff the
 * prompt leaves out, and never sees what another worker reported. Workers' claims meet only after discovery, in
 * clustering, the remembered dismissals, and verification.
 *
 * Run it from `/review --engine swarm`, with the review's own options (`--focus`, `--scope`, `--effort`) and
 * its own:
 *
 *   /review branch main --engine swarm [--workers N] [--wave-size N] [--worker-model <ref>]
 *                 [--worker-thinking <level>] [--verifier-model <ref>] [--verifier-thinking <level>] [--fresh]
 *
 * `--effort low` runs one wave unless `--workers` is given; `--effort high` runs every wave instead of stopping
 * once a wave adds no new issue. Concurrency and straggler handling are settings only.
 *
 * Its verifiers run commands when the review grants `bash` (the TUI's `reviewTools` setting, or `tools` of an
 * extension's `ctx.reviews.start`): each in a checkout of its own, which the review's setup prepared.
 *
 * The host resolves what is reviewed (uncommitted changes, a branch with or without its uncommitted changes, a
 * commit, or a pull request's code) and runs the engine as `review` work, so every client sees its progress (a step
 * per wave and for verification) and its detail (the target and models), and can cancel it. The engine reads the
 * change through the host: its hunks reach each worker and verifier as diff text in the prompt or as review_diff
 * pages, which the host counts as reviewed. The confirmed findings are submitted in the host's report shapes, which
 * validates them (anchors on changed lines) and writes the run's record, so the review opens into the same findings
 * conversation as any review's. The full report, with what the verifiers disputed or rejected, is the work's output.
 *
 * Defaults for models, thinking, and counts are this extension's settings; a flag overrides one for a run.
 */

import type { ModelThinkingLevel } from "@hansjm10/volt-ai";
import { defineManifest, type ExtensionAPI, type ReviewEngineContext } from "@hansjm10/volt-coding-agent";
import type { SwarmOptions } from "./types.ts";

export const threadMode = "review-engine";

const DEFAULT_WORKER_MODEL = "gpt-6-luna";
const DEFAULT_WORKER_THINKING: ModelThinkingLevel = "max";
const DEFAULT_VERIFIER_MODEL = "claude-opus-5-5";
const DEFAULT_VERIFIER_THINKING: ModelThinkingLevel = "high";
const DEFAULT_WORKERS = 30;
const DEFAULT_WAVE_SIZE = 10;
const DEFAULT_VERIFIER_CONCURRENCY = 6;
const MAX_WORKERS = 32;
const MAX_VERIFIER_CONCURRENCY = 16;
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const manifest = defineManifest({
	id: "swarm-review",
	displayName: "Swarm Review",
	description: "Reviews changes with many inexpensive reviewers in waves and verifies the clustered findings.",
	permissions: ["exec", "fs-write", "secrets"],
	settings: {
		type: "object",
		properties: {
			workerModel: {
				type: "string",
				title: "Worker model",
				description: "The model the reviewers use: provider/id, or a bare id.",
				default: DEFAULT_WORKER_MODEL,
			},
			workerThinking: {
				type: "string",
				title: "Worker thinking",
				enum: [...THINKING_LEVELS],
				default: DEFAULT_WORKER_THINKING,
			},
			verifierModel: {
				type: "string",
				title: "Verifier model",
				description: "The model the verifiers use: provider/id, or a bare id.",
				default: DEFAULT_VERIFIER_MODEL,
			},
			verifierThinking: {
				type: "string",
				title: "Verifier thinking",
				enum: [...THINKING_LEVELS],
				default: DEFAULT_VERIFIER_THINKING,
			},
			workers: {
				type: "integer",
				title: "Workers",
				description: "Most reviewers across all waves.",
				minimum: 1,
				maximum: MAX_WORKERS,
				default: DEFAULT_WORKERS,
			},
			waveSize: {
				type: "integer",
				title: "Wave size",
				description: "Reviewers per wave.",
				minimum: 1,
				maximum: MAX_WORKERS,
				default: DEFAULT_WAVE_SIZE,
			},
			concurrency: {
				type: "integer",
				title: "Concurrency",
				description: "Reviewers running at once within a wave; the wave size when unset.",
				minimum: 1,
				maximum: MAX_WORKERS,
			},
			verifierConcurrency: {
				type: "integer",
				title: "Verifier concurrency",
				description: "Verifier sessions at once; each cluster uses two.",
				minimum: 1,
				maximum: MAX_VERIFIER_CONCURRENCY,
				default: DEFAULT_VERIFIER_CONCURRENCY,
			},
			stragglerGrace: {
				type: "integer",
				title: "Straggler grace",
				description:
					"Seconds a slow reviewer gets after most of its wave finished; derived from the wave when unset.",
				minimum: 1,
				maximum: 3600,
			},
		},
	},
});

// ---------------------------------------------------------------------------
// Options and models

type Settings = Readonly<Record<string, string | boolean | number | undefined>>;

function integerOf(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) ? value : fallback;
}

function thinkingOf(value: unknown, fallback: ModelThinkingLevel): ModelThinkingLevel {
	return THINKING_LEVELS.find((level) => level === value) ?? fallback;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The run's options: the review's own (focus, scope, and effort, from the host), then the engine's parameters, each
 * over the extension's setting for it. Low effort runs one wave unless the run sets the workers; high effort runs
 * every wave. Concurrency and straggler grace are settings only. The host has checked every parameter against its
 * declaration.
 */
export function resolveOptions(
	engine: Pick<ReviewEngineContext, "params" | "target" | "tools">,
	settings: Settings,
): SwarmOptions {
	const { params } = engine;
	const { focus, scope, effort } = engine.target.controls;
	const budget = integerOf(settings.workers, DEFAULT_WORKERS);
	const wave = integerOf(params.waveSize, integerOf(settings.waveSize, DEFAULT_WAVE_SIZE));
	const workers = integerOf(params.workers, effort === "low" ? Math.min(budget, wave) : budget);
	const waveSize = Math.min(workers, wave);
	const model = stringOf(params.workerModel);
	const verifier = stringOf(params.verifierModel);
	const stragglerGrace = typeof settings.stragglerGrace === "number" ? settings.stragglerGrace : undefined;
	return {
		scope: [...scope],
		workers,
		waveSize,
		concurrency: integerOf(settings.concurrency, waveSize),
		stopWhenSaturated: effort !== "high",
		...(model ? { model } : {}),
		thinking: thinkingOf(params.workerThinking, thinkingOf(settings.workerThinking, DEFAULT_WORKER_THINKING)),
		...(verifier ? { verifier } : {}),
		verifierThinking: thinkingOf(
			params.verifierThinking,
			thinkingOf(settings.verifierThinking, DEFAULT_VERIFIER_THINKING),
		),
		verifierConcurrency: integerOf(settings.verifierConcurrency, DEFAULT_VERIFIER_CONCURRENCY),
		exec: engine.tools.includes("bash"),
		fresh: params.fresh === true,
		...(stragglerGrace !== undefined ? { stragglerGrace } : {}),
		...(focus ? { focus } : {}),
	};
}

export default function swarmReview(volt: ExtensionAPI) {
	volt.registerReviewEngine("swarm", {
		label: "Swarm",
		description: "Many reviewers in waves, their claims clustered by root cause, each cluster verified twice.",
		cost: "Much slower and costlier than the standard review: dozens of model sessions.",
		targets: ["uncommitted", "branch", "branch_uncommitted", "commit", "pr"],
		// Audited for paired remote clients: the options select models, counts, and timing, and the review is read-only
		// against a throwaway checkout. Commands run only with bash the host grants, which it never grants a remote review.
		remoteSafe: true,
		parameters: {
			type: "object",
			properties: {
				workers: {
					type: "integer",
					title: "Workers",
					description: `Most reviewers across all waves (1 to ${MAX_WORKERS}); the extension's setting by default.`,
					minimum: 1,
					maximum: MAX_WORKERS,
				},
				waveSize: {
					type: "integer",
					title: "Wave size",
					description: "Reviewers per wave; the extension's setting by default.",
					minimum: 1,
					maximum: MAX_WORKERS,
				},
				workerModel: {
					type: "string",
					title: "Worker model",
					description:
						"The model the reviewers use (provider/id, or a bare id); the extension's setting by default.",
					format: "model",
					minLength: 1,
					maxLength: 200,
				},
				workerThinking: {
					type: "string",
					title: "Worker thinking",
					enum: [...THINKING_LEVELS],
				},
				verifierModel: {
					type: "string",
					title: "Verifier model",
					description:
						"The model the verifiers use (provider/id, or a bare id); the extension's setting by default.",
					format: "model",
					minLength: 1,
					maxLength: 200,
				},
				verifierThinking: {
					type: "string",
					title: "Verifier thinking",
					enum: [...THINKING_LEVELS],
				},
				fresh: {
					type: "boolean",
					title: "Fresh",
					description: "Ignore the issues earlier reviews of this repository rejected.",
				},
			},
		},
		run: async (engine) => {
			const settings = volt.settings;
			// Registration and inventory need no review sessions, schemas or repository tools.
			const { runSwarmReview } = await import("./run.ts");
			await runSwarmReview(
				engine,
				resolveOptions(engine, settings),
				stringOf(settings.workerModel) ?? DEFAULT_WORKER_MODEL,
				stringOf(settings.verifierModel) ?? DEFAULT_VERIFIER_MODEL,
			);
		},
	});
}
