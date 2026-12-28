/** Private, runtime-only evidence for goal checks. No tool results or model messages are retained. */
import { createHash } from "node:crypto";
import { type BigIntStats, realpathSync, statSync } from "node:fs";
import type { AgentTool, AgentToolResult } from "@hansjm10/volt-agent-core";
import { RPC_GOAL_ITEMS_MAX, RPC_GOAL_NOTE_MAX_CHARS } from "@hansjm10/volt-protocol/wire-limits";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { AgentSession } from "./agent-session.ts";
import { defineTool, type ToolDefinition } from "./extensions/types.ts";
import type { GoalState } from "./goal.ts";
import type { GoalCheckOptions } from "./goal-check.ts";
import { parseGoalNote } from "./planning.ts";
import { resolveReadPath } from "./tools/path-utils.ts";
import { isRecord } from "./tools/present-utils.ts";
import { getRepositoryObservationContext, withRepositoryObservation } from "./tools/repository-observation.ts";

export const RECORD_TOOL_NAME = "record_goal_outcome";
const MAX_BYTES = 32 * 1024;

interface ReadSource {
	/** The prepared request, not the resolved target: the path may be a link. */
	path: string;
	canonical: string;
	revision: string;
}

/** A failed read can support this verdict but never a handoff to another checker. */
type NegativeOutcome = "ENOENT" | "ENOTDIR" | "ELOOP" | "non-regular";
type FileSource = ReadSource | { path: string; outcome: NegativeOutcome };

interface QuerySource {
	tool: "grep" | "find" | "ls";
	args: Record<string, unknown>;
	digest: string;
}

type VerdictSource = FileSource | QuerySource;

function negativeOutcome(error: Error): NegativeOutcome | undefined {
	if (!("code" in error)) return undefined;
	switch (error.code) {
		case "ENOENT":
		case "ENOTDIR":
		case "ELOOP":
			return error.code;
		case "EISDIR":
		case "ERR_NOT_REGULAR_FILE":
			return "non-regular";
	}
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

type FileProof = { canonical: string; stamp: string } | NegativeOutcome;

function fileStamp(file: BigIntStats): string {
	if (!file.isFile()) throw new Error("Not a regular file");
	return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** Repeat native path selection, but never open the target on the commit lane or for a negative read. */
function matchesProof(path: string, proof: FileProof, { cwd, settingsManager }: GoalCheckOptions): boolean {
	try {
		const target = resolveReadPath(path, cwd, { shellPath: settingsManager.getShellPath() });
		const canonical = realpathSync.native(target);
		const file = statSync(target, { bigint: true });
		if (typeof proof === "string") return proof === "non-regular" && !file.isFile();
		return canonical === proof.canonical && fileStamp(file) === proof.stamp;
	} catch (error) {
		return error instanceof Error && negativeOutcome(error) === proof;
	}
}

/** Probe each prepared request once, then compare every citation, including conflicting ones. */
async function verified<T extends { sources: VerdictSource[] }>(
	records: T[],
	tools: ReadonlyMap<string, AgentTool>,
	current: () => boolean,
	options: GoalCheckOptions,
	proof?: Map<string, FileProof>,
): Promise<T[]> {
	const requests = new Map<string, FileSource>();
	const queries = new Map<string, QuerySource[]>();
	for (const { sources } of records) {
		for (const source of sources) {
			if ("tool" in source) {
				const key = JSON.stringify([source.tool, source.args]);
				const citations = queries.get(key);
				if (citations) citations.push(source);
				else queries.set(key, [source]);
				continue;
			}
			// A stale negative citation must not prevent another finding's revision from being verified for retry.
			if ("revision" in source || !requests.has(source.path)) requests.set(source.path, source);
		}
	}
	const read = tools.get("read");
	const files = new Map<string, ReadSource | NegativeOutcome>();
	for (const [path, source] of requests) {
		if (!read || !current()) return [];
		if ("outcome" in source) {
			if (matchesProof(path, source.outcome, options)) {
				proof?.set(path, source.outcome);
				files.set(path, source.outcome);
			}
			continue;
		}
		try {
			const args = read.prepareArguments ? read.prepareArguments({ path }) : { path };
			const { result, goalRead } = await withRepositoryObservation(
				() => read.execute("verify", args, options.signal),
				"goal-check",
			);
			if (!current()) return [];
			if (!result.isError && goalRead) {
				proof?.set(path, { canonical: goalRead.path, stamp: fileStamp(goalRead.stat) });
				files.set(path, { path, canonical: goalRead.path, revision: goalRead.revision });
			}
		} catch {
			// A missing, unreadable or unsupported input is outstanding, not a failure of the new check.
		}
	}
	const confirmed = new Set<QuerySource>();
	for (const citations of queries.values()) {
		if (!current()) return [];
		const { tool, args } = citations[0]!;
		const query = tools.get(tool);
		if (!query) continue;
		try {
			const { result, goalQuery } = await withRepositoryObservation(
				() => query.execute("verify", args, options.signal),
				"goal-check",
			);
			if (!current()) return [];
			if (result.isError || !goalQuery) continue;
			for (const source of citations) if (source.digest === goalQuery) confirmed.add(source);
		} catch {
			// An unavailable or failed query cannot confirm any citation. Keep independent file findings.
		}
	}
	return records.filter(({ sources }) =>
		sources.every((source) => {
			if ("tool" in source) return confirmed.has(source);
			const file = files.get(source.path);
			if ("outcome" in source) return file === source.outcome;
			return typeof file === "object" && file.canonical === source.canonical && file.revision === source.revision;
		}),
	);
}

/** One disposable checker's pending observations, and only the obligations its actual handoff created. */
export class GoalReview {
	private readonly options: GoalCheckOptions;
	private readonly onVerify: () => void;
	private readonly lease: ReturnType<GoalCheckEvidence["begin"]>;
	private records: Finding[] = [];
	private readonly tools = new Map<string, AgentTool>();
	/** Snapshot of the references behind the findings actually shown to this checker. */
	private readonly priorSources = new Map<string, ReadSource[]>();
	/** One set per listed outcome, referencing only the bounded handoff and observation windows. */
	private readonly dependencies = new Map<string, VerdictSource[]>();
	/** Final probes, keyed by prepared request. Survives checker disposal until planning authorizes the write. */
	private readonly proof = new Map<string, FileProof>();
	private readonly remaining = new Set<string>();
	/** Keep the last gap's cutoff even after resolution: a replacement must still cite contrary evidence. */
	private readonly gaps = new Map<string, { at: number; open: boolean }>();
	/** Verdict sources remain citable even after falling out of the reusable observation window. */
	private readonly observations = new Map<number, VerdictSource>();
	private sourceBytes = 0;
	private readonly reusableObservations = new Set<number>();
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

	current = (): boolean => {
		if (!this.lease.current() || !this.options.inputsCurrent()) return false;
		for (const [path, proof] of this.proof) {
			if (!matchesProof(path, proof, this.options)) return false;
		}
		return true;
	};

	async prepare(session: AgentSession) {
		const { goal, tools } = this.options;
		for (const tool of session.state.tools) if (tools.includes(tool.name)) this.tools.set(tool.name, tool);
		if (this.lease.records.length) this.onVerify();
		const valid = await verified(this.lease.records, this.tools, this.lease.current, this.options);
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
			this.dependencies.set(record.id, record.sources);
			if (record.gap) this.gaps.set(record.id, { at: 0, open: true });
		}
		return priorReview;
	}

	/** Recheck live citations before disposal. Only file proofs have a synchronous commit guard. */
	async stillVerified(): Promise<boolean> {
		if (!this.dependencies.size || !this.lease.current()) return true; // The commit guard handles obsolete attempts.
		this.onVerify();
		const required = Array.from(this.dependencies, ([id, sources]) => ({ id, sources }));
		const valid = await verified(required, this.tools, this.lease.current, this.options, this.proof);
		if (valid.length === required.length) return true;
		const ids = new Set(valid.map(({ id }) => id));
		this.lease.replace(this.records.filter(({ id }) => ids.has(id)));
		return false;
	}

	private observe(tool: ToolDefinition): void {
		const execute = tool.execute.bind(tool);
		tool.execute = async (...args) => {
			const run = () => execute(...args);
			// Host revalidation already runs in an observation scope. It is not another model read.
			if (getRepositoryObservationContext()) return run();
			if (!this.lease.current()) throw new Error("This check is no longer current");
			let source: VerdictSource | undefined;
			let reusable = false;
			let result: AgentToolResult;
			if (tool.name === "read") {
				const params = args[1];
				if (!isRecord(params) || typeof params.path !== "string")
					throw new Error("Cannot verify this file observation");
				try {
					const captured = await withRepositoryObservation(run, "goal-check");
					result = captured.result;
					const { observation, goalRead } = captured;
					if (goalRead && !result.isError) {
						source = { path: params.path, canonical: goalRead.path, revision: goalRead.revision };
						// Non-text reads and excerpts that lost every line are current-check-only.
						reusable =
							observation?.kind === "read" &&
							(observation.endLine >= observation.startLine ||
								(observation.startLine === 1 && !observation.truncated));
					}
				} catch (error) {
					if (!(error instanceof Error)) throw error;
					const outcome = negativeOutcome(error);
					if (!outcome) throw error;
					source = { path: params.path, outcome };
					result = { isError: true, content: [{ type: "text", text: error.message }] };
				}
			} else if (tool.name === "grep" || tool.name === "find" || tool.name === "ls") {
				const params = args[1];
				if (!isRecord(params)) throw new Error("Cannot verify this query observation");
				const captured = await withRepositoryObservation(run, "goal-check");
				result = captured.result;
				if (!result.isError && captured.goalQuery) {
					// These native schemas are flat. Snapshot the prepared request in stable key order.
					const prepared = Object.fromEntries(
						Object.keys(params)
							.sort()
							.map((key) => [key, params[key]]),
					);
					source = { tool: tool.name, args: prepared, digest: captured.goalQuery };
				}
			} else result = await run();
			if (this.closed || !this.lease.current() || args[2]?.aborted) return result;
			const index = this.last + 1;
			const label = `obs:${index}`;
			if (source) {
				const size = bytes([label, source]) + 1;
				// Pool one window per possible outcome. Never issue a label we cannot verify later.
				if (this.sourceBytes + size > RPC_GOAL_ITEMS_MAX * MAX_BYTES)
					throw new Error("Too many file sources for one goal check");
				this.observations.set(index, source);
				this.sourceBytes += size;
				if (reusable && this.observationBytes + size >= MAX_BYTES) {
					this.reusableObservations.clear();
					this.observationBytes = 0;
				}
				if (reusable && size < MAX_BYTES) {
					this.reusableObservations.add(index);
					this.observationBytes += size;
				}
			}
			this.last = index;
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
		const sources = new Set<VerdictSource>();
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
				const source = this.observations.get(index);
				if (source) sources.add(source);
				if (!this.reusableObservations.has(index)) reusable = false;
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
		// Only an accepted replacement retires a finding's file and query dependencies.
		const required = [...sources];
		if (required.length) this.dependencies.set(id, required);
		else this.dependencies.delete(id);
		const others = this.records.filter((record) => record.id !== id);
		if (reusable && required.every((source) => "canonical" in source)) {
			const updated = [...others, { id, note, ...(gap && { gap }), sources: required }];
			if (this.lease.replace(updated)) {
				this.records = updated;
				return true;
			}
		}
		this.lease.replace(others);
		this.records = others;
		return false;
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
		this.reusableObservations.clear();
	}
}
