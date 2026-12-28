/** Private, runtime-only evidence for replacement goal checkers. No tool results or model messages are retained. */
import { createHash } from "node:crypto";
import type { AgentTool, AgentToolResult } from "@hansjm10/volt-agent-core";
import { RPC_GOAL_ITEMS_MAX, RPC_GOAL_NOTE_MAX_CHARS } from "@hansjm10/volt-protocol/wire-limits";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { AgentSession } from "./agent-session.ts";
import { defineTool, type ToolDefinition } from "./extensions/types.ts";
import type { GoalState } from "./goal.ts";
import type { GoalCheckOptions } from "./goal-check.ts";
import { parseGoalNote } from "./planning.ts";
import { isRecord } from "./tools/present-utils.ts";
import {
	getRepositoryObservationContext,
	RepositoryObservationError,
	withRepositoryObservation,
} from "./tools/repository-observation.ts";

export const RECORD_TOOL_NAME = "record_goal_outcome";
const MAX_BYTES = 32 * 1024;

interface ReadSource {
	/** The prepared request, not the resolved target: the path may be a link. */
	path: string;
	canonical: string;
	revision: string;
}

interface Finding {
	id: string;
	note: string;
	gap?: string;
	sources: ReadSource[];
}

function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

function goalRevision({ sessionId, id, objective, items, assumptions }: GoalState): string {
	// A stop/resume changes status and resets checks, but does not change the checker's inputs.
	return createHash("sha256")
		.update(JSON.stringify([sessionId, id, objective, items, assumptions]))
		.digest("hex");
}

/** Owned by the parent. Replacing an attempt revokes its write lease even if all its inputs match. */
export class GoalCheckEvidence {
	private goal?: string;
	private binding?: string;
	private attempt?: symbol;
	private records: Finding[] = [];

	revoke(): void {
		this.attempt = undefined;
	}

	clear(): void {
		this.revoke();
		this.goal = undefined;
		this.binding = undefined;
		this.records = [];
	}

	planningChanged(goal: GoalState | undefined): void {
		this.revoke();
		if (!goal || goal.status === "complete" || goal.status === "incomplete" || this.goal !== goalRevision(goal))
			this.clear();
	}

	begin(options: GoalCheckOptions) {
		const { commands, signal } = options;
		const goal = goalRevision(options.goal);
		const binding =
			commands.reusable && options.binding !== undefined
				? createHash("sha256").update(options.binding).update(commands.revision).digest("hex")
				: undefined;
		if (!binding || this.goal !== goal || this.binding !== binding) this.clear();
		this.goal = goal;
		this.binding = binding;
		const attempt = Symbol();
		this.attempt = attempt;
		const current = () => this.attempt === attempt && !signal?.aborted && options.current();
		return {
			current,
			records: this.records,
			replace: (records: Finding[]) => {
				if (!current() || !binding) return false;
				if (records.length > RPC_GOAL_ITEMS_MAX || bytes({ goal, binding, records }) > MAX_BYTES) return false;
				this.records = records;
				return true;
			},
		};
	}
}

const recordSchema = Type.Object(
	{
		id: Type.String({ description: "ID of one listed outcome" }),
		note: Type.String({
			description: `What you observed that supports the finding, at most ${RPC_GOAL_NOTE_MAX_CHARS} characters`,
		}),
		gap: Type.Optional(
			Type.String({
				description: `If the outcome does not hold, what is missing, at most ${RPC_GOAL_NOTE_MAX_CHARS} characters`,
			}),
		),
		sources: Type.Array(Type.String(), {
			minItems: 1,
			description:
				"All supporting sources: obs:N from tool results, prior:ID for an outcome in priorReview.records, or command:N for command list position N, starting at 1",
		}),
	},
	{ additionalProperties: false },
);

/** Re-read each distinct request once with this checker's own native tool, without adding messages to its context. */
async function verified(
	records: Finding[],
	read: AgentTool | undefined,
	current: () => boolean,
	signal?: AbortSignal,
): Promise<Finding[]> {
	const files = new Map<string, ReadSource | undefined>();
	for (const { sources } of records) {
		for (const { path } of sources) {
			if (files.has(path)) continue;
			if (!read || !current()) return [];
			files.set(path, undefined);
			try {
				const args = read.prepareArguments ? read.prepareArguments({ path }) : { path };
				const { result, observation } = await withRepositoryObservation(
					() => read.execute("verify", args, signal),
					"goal-check",
				);
				if (!current()) return [];
				if (!result.isError && observation?.kind === "read")
					files.set(path, { path, canonical: observation.path, revision: observation.revision });
			} catch {
				// A missing, unreadable or unsupported input is outstanding, not a failure of the new check.
			}
		}
	}
	return records.filter(({ sources }) =>
		sources.every((source) => {
			const file = files.get(source.path);
			return file?.canonical === source.canonical && file.revision === source.revision;
		}),
	);
}

/** One disposable checker's pending observations, and only the obligations its actual handoff created. */
export class GoalReview {
	private readonly options: GoalCheckOptions;
	private readonly onVerify: () => void;
	private readonly lease: ReturnType<GoalCheckEvidence["begin"]>;
	private records: Finding[] = [];
	private read?: AgentTool;
	/** Snapshot of the references behind the findings actually shown to this checker. */
	private readonly priorSources = new Map<string, ReadSource[]>();
	private readonly remaining = new Set<string>();
	/** Keep the last gap's cutoff even after resolution: a replacement must still cite contrary evidence. */
	private readonly gaps = new Map<string, { at: number; open: boolean }>();
	/** Only reusable metadata is bounded and evictable. The sequence numbers still identify issued labels. */
	private readonly observations = new Map<number, ReadSource>();
	private observationBytes = 0;
	private last = 0;
	private visible = 0;
	private consumed = 0;
	private uncertain = false;
	private closed = false;

	constructor(options: GoalCheckOptions, onVerify: () => void) {
		this.options = options;
		this.onVerify = onVerify;
		this.lease = options.evidence.begin(options);
	}

	current = (): boolean => this.lease.current() && this.options.inputsCurrent();

	async prepare(session: AgentSession) {
		const { goal, signal, tools } = this.options;
		this.read = session.state.tools.find((tool) => tool.name === "read");
		if (this.lease.records.length) this.onVerify();
		const valid = await verified(this.lease.records, this.read, this.lease.current, signal);
		// Keep canonical targets and revision hashes private to the host. Count the exact serialized
		// form sent to the checker, including escaping, indentation, the field name and all remaining IDs.
		const handoff = (records: Finding[]) => ({
			records: records.map(({ sources, ...finding }) => ({
				...finding,
				sources: sources.map(({ path }) => ({ path })),
			})),
			remaining: goal.items.map((item) => item.id).filter((id) => !records.some((record) => record.id === id)),
		});
		for (const record of valid) {
			const candidate = [...this.records, record];
			if (Buffer.byteLength(JSON.stringify({ priorReview: handoff(candidate) }, undefined, 1)) <= MAX_BYTES)
				this.records = candidate;
		}
		this.lease.replace(this.records);
		// Only the isolated session's definitions. Leave argument preparation, authorization and presentation intact.
		for (const name of tools) {
			const tool = session.getToolDefinition(name);
			if (tool) this.observe(tool);
		}
		session.subscribe((event) => {
			// A model cannot have seen a result from the response that also calls the recorder.
			if (event.type === "message_end" && event.message.role === "assistant") this.visible = this.last;
			if (event.type === "tool_execution_end" && event.isError && tools.includes(event.toolName))
				this.uncertain = true;
		});
		if (!this.records.length || !this.current()) return undefined;
		const priorReview = handoff(this.records);
		for (const id of priorReview.remaining) this.remaining.add(id);
		for (const record of this.records) {
			this.priorSources.set(`prior:${record.id}`, record.sources);
			if (record.gap) this.gaps.set(record.id, { at: 0, open: true });
		}
		return priorReview;
	}

	/** Even files the checker reread may have changed before it reported. */
	async stillVerified(): Promise<boolean> {
		if (!this.records.length || !this.lease.current()) return true; // The commit guard handles obsolete attempts.
		this.onVerify();
		const valid = await verified(this.records, this.read, this.lease.current, this.options.signal);
		if (valid.length === this.records.length) return true;
		this.lease.replace(valid);
		return false;
	}

	private observe(tool: ToolDefinition): void {
		const execute = tool.execute.bind(tool);
		tool.execute = async (...args) => {
			const run = () => execute(...args);
			// Host revalidation already runs in an observation scope. It is not another model read.
			if (getRepositoryObservationContext()) return run();
			if (!this.lease.current()) throw new Error("This check is no longer current");
			let file: ReadSource | undefined;
			let result: AgentToolResult;
			if (tool.name === "read") {
				try {
					const captured = await withRepositoryObservation(run, "goal-check");
					result = captured.result;
					const { observation } = captured;
					const params = args[1];
					if (
						observation?.kind === "read" &&
						(observation.endLine >= observation.startLine ||
							(observation.startLine === 1 && !observation.truncated)) &&
						isRecord(params) &&
						typeof params.path === "string"
					) {
						file = { path: params.path, canonical: observation.path, revision: observation.revision };
					}
				} catch (error) {
					if (
						error instanceof Error &&
						"code" in error &&
						(error.code === "ENOENT" ||
							error.code === "ENOTDIR" ||
							error.code === "EISDIR" ||
							error.code === "ELOOP" ||
							error.code === "ERR_NOT_REGULAR_FILE")
					) {
						// Absence of a regular file is evidence for this check, but has no revision to revalidate.
						result = { isError: true, content: [{ type: "text", text: error.message }] };
					} else if (error instanceof RepositoryObservationError && error.status === "unsupported") {
						// Images and non-text files can still be reviewed now, just not reused.
						result = await run();
					} else throw error;
				}
			} else result = await run();
			if (this.closed || !this.lease.current() || args[2]?.aborted) return result;
			const label = `obs:${++this.last}`;
			if (file && !result.isError) {
				const size = bytes([label, file]) + 1;
				if (this.observationBytes + size >= MAX_BYTES) {
					this.observations.clear();
					this.observationBytes = 0;
				}
				if (size < MAX_BYTES) {
					this.observations.set(this.last, file);
					this.observationBytes += size;
				}
			}
			return { ...result, content: [...result.content, { type: "text", text: `Source: ${label}` }] };
		};
	}

	readonly tool = defineTool({
		name: RECORD_TOOL_NAME,
		label: RECORD_TOOL_NAME,
		description:
			"Record a checked outcome without ending the check. Cite every observation since the last record and any earlier sources it relies on. Replaces that outcome's earlier record.",
		parameters: recordSchema,
		executionMode: "sequential",
		prepareArguments(input) {
			if (!Check(recordSchema, input) || bytes(input) > MAX_BYTES)
				throw new Error("Invalid or excessive outcome record; use id, note, optional gap and sources only");
			return input;
		},
		execute: async (_call, input) => {
			const saved = this.record(input);
			return {
				content: [
					{
						type: "text",
						text: saved ? "Recorded. Continue checking." : "Reviewed for this check only. Continue checking.",
					},
				],
				details: {},
			};
		},
	});

	private record(input: Static<typeof recordSchema>): boolean {
		if (this.closed || !this.lease.current()) throw new Error("This check is no longer current");
		const { id } = input;
		if (!this.options.goal.items.some((item) => item.id === id)) throw new Error("Use a listed outcome id");
		const note = parseGoalNote(input.note, "note");
		const gap = input.gap === undefined ? undefined : parseGoalNote(input.gap, "gap");
		const sources = new Set<ReadSource>();
		const cited = new Set(input.sources);
		if (cited.size !== input.sources.length) throw new Error("Cite each source once");
		let reusable = !this.uncertain;
		let latestObservation = 0;
		for (const label of cited) {
			const prior = this.priorSources.get(label);
			if (prior) {
				for (const file of prior) sources.add(file);
				continue;
			}
			const index = Number(label.slice(4));
			if (label === `obs:${index}` && Number.isInteger(index) && index > 0 && index <= this.last) {
				if (index > this.visible) throw new Error("Review the observation before recording it");
				latestObservation = Math.max(latestObservation, index);
				const file = this.observations.get(index);
				if (file) sources.add(file);
				else reusable = false;
			} else {
				const command = Number(label.slice(8));
				if (label !== `command:${command}` || !this.options.commands.results.has(command))
					throw new Error("Cite a completed observation, a priorReview record or an identifiable command result");
				// The command's inputs are unknown, even if its result is unchanged.
				reusable = false;
			}
		}
		for (let index = this.consumed + 1; index <= this.last; index++) {
			if (!cited.has(`obs:${index}`)) throw new Error(`Include obs:${index} too`);
		}
		// Each record must stand on its own, even when an earlier one already satisfied the handoff.
		const initiallyRemaining = this.priorSources.size > 0 && !this.priorSources.has(`prior:${id}`);
		if (initiallyRemaining && !latestObservation)
			throw new Error("Cite an observation from this check for the remaining outcome");
		const lastGap = this.gaps.get(id);
		if (lastGap && latestObservation <= lastGap.at)
			throw new Error("Cite a fresh observation to update the gap or fresh contrary evidence to clear it");
		this.consumed = this.last;
		this.uncertain = false;
		this.remaining.delete(id);
		if (gap) this.gaps.set(id, { at: this.last, open: true });
		else if (lastGap) lastGap.open = false;
		const others = this.records.filter((record) => record.id !== id);
		const updated = [...others, { id, note, ...(gap && { gap }), sources: [...sources] }];
		const saved = reusable && this.lease.replace(updated);
		if (!saved) this.lease.replace(others);
		this.records = saved ? updated : others;
		return saved;
	}

	accept(checked: GoalState): void {
		if (this.remaining.size)
			throw new Error(`Check and record the remaining outcomes first: ${[...this.remaining].join(", ")}`);
		for (const [id, gap] of this.gaps) {
			if (gap.open && !checked.items.some((item) => item.id === id && item.status === "open"))
				throw new Error(`Include the gap for ${id} or record fresh contrary evidence first`);
		}
		this.close();
	}

	close(): void {
		this.closed = true;
		this.observations.clear();
	}
}
