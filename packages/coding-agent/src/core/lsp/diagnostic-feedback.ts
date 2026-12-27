import { createHash } from "node:crypto";
import type { LspDiagnostic } from "./client.ts";
import { SEVERITY_NAMES } from "./config.ts";
import { compareWithBaseline } from "./diagnostic-baseline.ts";
import type { LspFreshness, LspProjectContext } from "./outcome.ts";

export const MAX_FEEDBACK_FILES = 256;
export const MAX_FEEDBACK_FINGERPRINTS = 4096;
export const MAX_AUTOMATIC_REPORT_BYTES = 8 * 1024;
const MAX_CROSS_FILE_REPORTS = 5;
export const DIAGNOSTIC_LIMIT_ADVICE = "Run the project's build or type check.";
const AUTOMATIC_LIMITS = {
	count: "shared diagnostic limit across files",
	bytes: `${MAX_AUTOMATIC_REPORT_BYTES / 1024} KiB limit`,
	files: `limit of ${MAX_CROSS_FILE_REPORTS} other files`,
};
/** Reports whose emitted findings stay retractable; the oldest is forgotten first. */
const MAX_RETRACTABLE_REPORTS = 64;

export interface DiagnosticFeedbackSnapshot {
	path: string;
	displayPath: string;
	diagnostics: LspDiagnostic[];
	freshness: LspFreshness;
	projectContext?: LspProjectContext;
	/** Other files require a known-clean baseline or prior automatic eligibility. */
	otherFile?: boolean;
	wasClean?: boolean;
	/**
	 * Mutated file only: its findings before the mutation and the content each set
	 * describes. Without it, findings are compared against earlier deliveries.
	 */
	baseline?: { diagnostics: LspDiagnostic[]; before: string; after: string };
}

interface Delivery {
	sequence: number;
	crossEligible: boolean;
	/** The one-line count of pre-existing findings was delivered. */
	summarized: boolean;
	fingerprints: Map<string, string>;
}

export function reportableDiagnostics(diagnostics: LspDiagnostic[], maxSeverity: number): LspDiagnostic[] {
	return diagnostics
		.filter((item) => (item.severity ?? 1) <= maxSeverity)
		.sort((a, b) => (a.severity ?? 1) - (b.severity ?? 1) || a.range.start.line - b.range.start.line);
}

function omissionNotice(count: number, limits: Iterable<string>, advice: Iterable<string>): string {
	const entries = count === 1 ? "entry" : "entries";
	return `... and ${count} more ${entries} omitted (automatic report truncated: ${[...limits].join(", ")}). ${[...advice].join(" ")}`;
}

function fingerprint(diagnostic: LspDiagnostic): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				diagnostic.message,
				diagnostic.range.start.line,
				diagnostic.range.start.character,
				diagnostic.range.end.line,
				diagnostic.range.end.character,
				diagnostic.severity ?? 1,
				diagnostic.code ?? null,
				diagnostic.source ?? null,
			]),
		)
		.digest("hex");
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function label(snapshot: DiagnosticFeedbackSnapshot, mode: "new" | "unbaselined" | "other"): string {
	const limitedContext = snapshot.projectContext === "not-detected" || snapshot.projectContext === "unknown";
	const qualifiers = snapshot.freshness === "unverified" ? ["unversioned", "freshness: unverified"] : ["fresh"];
	if (limitedContext) qualifiers.push("Swift context unverified");
	if (mode === "unbaselined") qualifiers.push("pre-edit baseline unavailable, may include pre-existing findings");
	const noun = snapshot.freshness === "unverified" || limitedContext ? "best-effort diagnostics" : "diagnostics";
	const text = `${mode === "new" ? `New ${noun}` : noun[0].toUpperCase() + noun.slice(1)} (${qualifiers.join("; ")}):`;
	return mode === "other" ? `Newly failing in other open files:\n${text}` : text;
}

/** Bounded automatic-delivery state, independent of the client's publication cache. */
export class LspDiagnosticFeedback {
	private files = new Map<string, Delivery>();
	private fingerprintCount = 0;
	/** Findings each recent report emitted, and the files whose pre-existing summary it settled, by sequence. */
	private emitted = new Map<
		number,
		{ findings: Array<{ key: string; hash: string; confidence: string }>; summarized: string[] }
	>();

	clear(): void {
		this.files.clear();
		this.fingerprintCount = 0;
		this.emitted.clear();
	}

	/**
	 * Make the findings report `sequence` emitted reportable again: the report
	 * was never shown. Findings a later report re-emitted stay delivered.
	 */
	retract(sequence: number): void {
		const report = this.emitted.get(sequence);
		this.emitted.delete(sequence);
		for (const { key, hash, confidence } of report?.findings ?? []) {
			const delivery = this.files.get(key);
			if (delivery?.fingerprints.get(hash) !== confidence) continue;
			delivery.fingerprints.delete(hash);
			this.fingerprintCount--;
		}
		for (const key of report?.summarized ?? []) {
			const delivery = this.files.get(key);
			if (delivery) delivery.summarized = false;
		}
	}

	forget(serverKey: string, path?: string): void {
		const prefix = `${serverKey}\u0000`;
		for (const key of this.files.keys()) {
			if (path === undefined ? key.startsWith(prefix) : key === prefix + path) this.remove(key);
		}
	}

	private remove(key: string): void {
		this.fingerprintCount -= this.files.get(key)?.fingerprints.size ?? 0;
		this.files.delete(key);
	}

	/**
	 * Called synchronously with current snapshots. A mutated file with a baseline
	 * reports only findings the mutation introduced; otherwise only fully emitted
	 * findings consume delivery state.
	 */
	render(
		serverKey: string,
		sequence: number,
		snapshots: DiagnosticFeedbackSnapshot[],
		maxSeverity: number,
		maxDiagnostics: number,
		prefix = "",
		reservedBytes = 0,
	): string {
		const advice = {
			overLimit: `Explicit lsp diagnostics share the same count limit (${maxDiagnostics} per file). ${DIAGNOSTIC_LIMIT_ADVICE}`,
			withinLimit: `Use lsp diagnostics for current findings in each file with at most ${plural(maxDiagnostics, "reportable diagnostic")}.`,
			recovery: "File queries do not replay recovery notices.",
		};
		const limitsHit = new Set<string>();
		const suggestions = new Set<string>();
		let omitted = 0;
		const omit = (limit: string, suggestion: string, count = 1) => {
			omitted += count;
			limitsHit.add(limit);
			suggestions.add(suggestion);
		};
		// Reserve the separator and the longest mixed-file notice before marking anything delivered.
		const footer = omissionNotice(Number.MAX_SAFE_INTEGER, Object.values(AUTOMATIC_LIMITS), Object.values(advice));
		const lines: string[] = [];
		let bytes = reservedBytes + Buffer.byteLength(`\n${footer}`);
		let emitted = 0;
		let otherFiles = 0;
		const delivered: Array<{ key: string; hash: string; confidence: string }> = [];
		const summarized: string[] = [];
		const append = (text: string): boolean => {
			const size = Buffer.byteLength(text) + (lines.length ? 1 : 0);
			if (bytes + size > MAX_AUTOMATIC_REPORT_BYTES) return false;
			lines.push(text);
			bytes += size;
			return true;
		};
		if (prefix) append(prefix);
		for (const snapshot of snapshots) {
			if (snapshot.freshness !== "fresh" && snapshot.freshness !== "unverified") continue;
			const key = `${serverKey}\u0000${snapshot.path}`;
			let delivery = this.files.get(key);
			if (delivery && delivery.sequence > sequence) continue;
			if (snapshot.otherFile && !snapshot.wasClean && !delivery?.crossEligible) continue;
			if (!delivery) delivery = { sequence, crossEligible: false, summarized: false, fingerprints: new Map() };
			if (snapshot.otherFile && snapshot.wasClean) {
				// A known-clean baseline already resolved every earlier delivery.
				delivery.crossEligible = true;
				this.fingerprintCount -= delivery.fingerprints.size;
				delivery.fingerprints.clear();
			}
			delivery.sequence = sequence;
			// Touch LRU before reconciliation, keeping both files and fixed-size hashes bounded.
			this.files.delete(key);
			this.files.set(key, delivery);
			const items = reportableDiagnostics(snapshot.diagnostics, maxSeverity);
			// An explicit lookup counts the whole file, including duplicates and suppressed findings.
			const overLimit = items.length > maxDiagnostics;
			const lookup = overLimit ? advice.overLimit : advice.withinLimit;
			const current = new Map(items.map((item) => [fingerprint(item), item]));
			const confidence = `${snapshot.freshness}:${snapshot.projectContext ?? ""}`;
			const baseline = snapshot.baseline;
			let changed: [string, LspDiagnostic][];
			let recovery = "";
			let summary = "";
			if (baseline) {
				const comparison = compareWithBaseline(
					reportableDiagnostics(baseline.diagnostics, maxSeverity),
					baseline.before,
					items,
					baseline.after,
				);
				const introduced = new Set(comparison.introduced);
				changed = [...current].filter(([, diagnostic]) => introduced.has(diagnostic));
				// The baseline accounts for every earlier delivery; later checks without one
				// (and cross-file checks) compare against this snapshot.
				this.fingerprintCount += current.size - delivery.fingerprints.size;
				delivery.fingerprints = new Map([...current.keys()].map((hash) => [hash, confidence]));
				if (comparison.resolved && snapshot.freshness === "fresh")
					recovery = `${snapshot.displayPath}: ${plural(comparison.resolved, "diagnostic")} present before this edit no longer reported (fresh snapshot; not a build check).`;
				if (comparison.preexisting && !delivery.summarized) {
					const hint = overLimit
						? `${plural(items.length, "current diagnostic")} in this file`
						: "use lsp diagnostics for the full list";
					summary = `${snapshot.displayPath}: ${plural(comparison.preexisting, "pre-existing diagnostic")} not shown (present before this edit; ${hint}).`;
				}
			} else {
				let removed = 0;
				for (const hash of delivery.fingerprints.keys()) {
					if (!current.has(hash)) {
						delivery.fingerprints.delete(hash);
						this.fingerprintCount--;
						removed++;
					}
				}
				changed = [...current].filter(([hash]) => delivery.fingerprints.get(hash) !== confidence);
				if (removed && snapshot.freshness === "fresh")
					recovery = `${snapshot.displayPath}: ${plural(removed, "previously reported diagnostic")} no longer reported (fresh snapshot; not a build check).`;
			}
			let header = label(snapshot, snapshot.otherFile ? "other" : baseline ? "new" : "unbaselined");
			if (snapshot.otherFile && (changed.length || recovery)) {
				if (otherFiles >= MAX_CROSS_FILE_REPORTS) {
					if (changed.length) omit(AUTOMATIC_LIMITS.files, lookup, changed.length);
					if (recovery) omit(AUTOMATIC_LIMITS.files, advice.recovery);
					continue;
				}
				otherFiles++;
			}
			// Without a baseline, recovery leads; with one, the introduced findings do.
			if (!baseline && recovery && !append(recovery)) omit(AUTOMATIC_LIMITS.bytes, advice.recovery);
			for (const [hash, diagnostic] of changed) {
				if (emitted >= Math.max(0, maxDiagnostics)) {
					omit(AUTOMATIC_LIMITS.count, lookup);
					continue;
				}
				const severity = SEVERITY_NAMES[diagnostic.severity ?? 1] ?? "error";
				const code =
					diagnostic.code !== undefined
						? ` [${diagnostic.source ? `${diagnostic.source} ` : ""}${diagnostic.code}]`
						: "";
				const message = diagnostic.message.replace(/\s+/g, " ").trim();
				const line = `${snapshot.displayPath}(${diagnostic.range.start.line + 1},${diagnostic.range.start.character + 1}): ${severity}: ${message}${code}`;
				if (!append(`${header ? `${header}\n` : ""}${line}`)) {
					omit(AUTOMATIC_LIMITS.bytes, lookup);
					continue;
				}
				header = "";
				emitted++;
				if (baseline) continue;
				if (!delivery.fingerprints.has(hash)) this.fingerprintCount++;
				delivery.fingerprints.set(hash, confidence);
				delivered.push({ key, hash, confidence });
			}
			if (baseline && recovery && !append(recovery)) omit(AUTOMATIC_LIMITS.bytes, advice.recovery);
			// After a report for the mutated file, every current finding was listed,
			// summarized, or covered by a truncation notice; later edits summarize nothing.
			if (!snapshot.otherFile) {
				if (summary && overLimit && !suggestions.has(lookup)) summary += ` ${lookup}`;
				if (!summary || append(summary)) {
					if (!delivery.summarized) summarized.push(key);
					delivery.summarized = true;
				} else omit(AUTOMATIC_LIMITS.bytes, lookup);
			}
		}
		if (delivered.length || summarized.length) {
			this.emitted.set(sequence, { findings: delivered, summarized });
			if (this.emitted.size > MAX_RETRACTABLE_REPORTS) this.emitted.delete(this.emitted.keys().next().value!);
		}
		while (this.files.size > MAX_FEEDBACK_FILES || this.fingerprintCount > MAX_FEEDBACK_FINGERPRINTS) {
			this.remove(this.files.keys().next().value!);
		}
		if (omitted) lines.push(omissionNotice(omitted, limitsHit, suggestions));
		return lines.join("\n");
	}
}
