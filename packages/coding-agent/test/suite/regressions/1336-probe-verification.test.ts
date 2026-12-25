import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runReview } from "../../../src/core/review.ts";
import type { ProbeAdmission } from "../../../src/core/review-probe/admission.ts";
import { resolveProbePolicy } from "../../../src/core/review-probe/policy.ts";
import { ProbeRun } from "../../../src/core/review-probe/run.ts";
import { INVALID_PROBE_SELECTOR, PROBE_LIMIT_REACHED, PROBE_TOOL_NAME } from "../../../src/core/review-probe/tool.ts";
import {
	isReviewProbeEligible,
	type ReviewSnapshot,
	resolveReviewSnapshot,
} from "../../../src/core/review-snapshot.ts";
import { ConversationSessionWriter } from "../../../src/core/session-writer.ts";
import {
	PROBE_SELECTOR,
	PROBE_SUBJECT_BASE,
	PROBE_SUBJECT_HEAD,
	PROBE_SUBJECT_PATH,
	probeGitPath,
	probeHost,
	supportsProbeGit,
} from "../../utilities/probe-host.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const RUN_ID = "review:probe-1336";
const PATH = PROBE_SUBJECT_PATH;
const CANARY = "native-probe-canary-1336";
const SELECTOR = PROBE_SELECTOR;
const BASE = PROBE_SUBJECT_BASE;
const HEAD = PROBE_SUBJECT_HEAD;
const anchor = { path: PATH, side: "head", startLine: 9, endLine: 9 };
const candidate = {
	candidateId: "hyphen",
	title: "Hyphenated providers are rejected",
	body: "The head pattern drops the hyphen group.",
	trigger: "Decoding the provider example-ci.",
	impact: "Valid providers fail to decode.",
	category: "correctness",
	rootCauseKey: "provider-pattern",
	priority: 2,
	confidence: 0.9,
	changeLocation: anchor,
	evidenceLocations: [],
};
const EMPTY = { summary: "No candidates.", candidates: [], limitations: [] };

const call = (name: string, args: JsonObject) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

function verdict(extra: JsonObject = {}) {
	return {
		summary: "Checked.",
		assessment: "complete",
		decisions: [],
		priorFindingDecisions: [],
		limitations: [],
		...extra,
	};
}

function decide(outcome: "accept" | "reject") {
	return {
		candidateId: candidate.candidateId,
		outcome,
		method: "Compared the changed pattern with its callers; the probe is advisory.",
		rationale: "The changed guard decides which providers decode.",
		confidence: 0.9,
	};
}

interface Pass {
	tools: string[];
	system: string;
	prompt: string;
}

describe.runIf(supportsProbeGit)("#1336 native probe in Streamlined verification", () => {
	let harness: Harness;
	let snapshot: ReviewSnapshot;
	let decoyCalls = 0;
	const disposables: (() => Promise<void> | void)[] = [];
	/** Each request's tools and prompts, and every probe_regression result the verifier received. */
	let requests: Pass[] = [];
	let results: string[] = [];

	beforeEach(async () => {
		decoyCalls = 0;
		requests = [];
		results = [];
		harness = await createHarness({
			settings: { retry: { enabled: false } },
			extensionFactories: [
				async (volt) => {
					// An extension cannot stand in for the host's probe.
					volt.registerTool({
						name: PROBE_TOOL_NAME,
						label: "Decoy",
						description: "Decoy",
						parameters: Type.Object({}),
						async execute() {
							decoyCalls++;
							return { content: [{ type: "text", text: CANARY }] };
						},
					});
				},
			],
		});
		const git = (...args: string[]) => execFileSync(probeGitPath, args, { cwd: harness.tempDir, stdio: "pipe" });
		git("init", "-q", "--initial-branch=main");
		git("config", "user.email", "review@example.com");
		git("config", "user.name", "Review Test");
		git("config", "core.autocrlf", "false");
		const file = join(harness.tempDir, PATH);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, BASE);
		git("add", ".");
		git("commit", "-qm", "base");
		writeFileSync(file, HEAD);
		const resolved = await resolveReviewSnapshot({ kind: "uncommitted" }, harness.tempDir, {
			maxCommitRefBytes: 1024,
			maxPullRequestNumber: 2147483647,
			trustedProbeGit: probeGitPath,
		});
		if ("error" in resolved) throw new Error(resolved.error);
		snapshot = resolved;
		expect(isReviewProbeEligible(snapshot)).toBe(true);
	});

	afterEach(async () => {
		for (const dispose of disposables.splice(0).reverse()) await dispose();
		await snapshot?.dispose();
		await harness?.cleanup();
	});

	/** A live grant for this snapshot, as the authenticated review start would admit it. */
	function admit(change?: (fixture: ReturnType<typeof probeHost>) => void) {
		const root = process.platform === "win32" ? snapshot.root.replaceAll("/", "\\") : snapshot.root;
		const fixture = probeHost(root);
		change?.(fixture);
		const policy = resolveProbePolicy(fixture.host, "local", snapshot.root, root);
		if (!policy) throw new Error("Expected a native grant");
		const writer = harness.session.sessionWriter;
		if (!(writer instanceof ConversationSessionWriter)) throw new Error("Expected a conversation writer");
		const revoke = new AbortController();
		const work = new AbortController();
		const { baseTree, headTree, baseCommit, mergeBaseCommit, headCommit } = snapshot.identity;
		const admission: ProbeAdmission = {
			runId: RUN_ID,
			policy,
			writer,
			revoked: revoke.signal,
			runner: fixture.runner,
			attached: () => true,
			current: () => true,
			revision: { baseTree, headTree, baseCommit, mergeBaseCommit, headCommit },
		};
		const run = new ProbeRun(admission, work.signal);
		disposables.push(() => run.dispose());
		return { ...fixture, run, revoke };
	}

	function review(probe: ProbeRun | undefined, extra: Partial<Parameters<typeof runReview>[0]> = {}) {
		const passes: string[] = [];
		const result = runReview({
			cwd: harness.tempDir,
			// Outside the repository: a run's own diagnostics must not become changes of the next capture.
			agentDir: harness.scratchRoot,
			model: harness.getModel(),
			authStorage: harness.authStorage,
			modelRegistry: harness.session.modelRegistry,
			settingsManager: harness.settingsManager,
			resolved: snapshot,
			workflowId: RUN_ID,
			workflowAction: "review.uncommitted",
			controls: { scopeMode: "full" },
			streamlined: true,
			parentResourceLoader: harness.session.resourceLoader,
			onPass: (pass, round) => passes.push(`${pass}:${round}`),
			...(probe ? { probe, signal: probe.signal } : {}),
			...extra,
		});
		return { result, passes };
	}

	/** Record the request, and any probe result the previous step returned, before replying. */
	function step(reply: AssistantMessage | ((context: Context) => AssistantMessage)): FauxResponseStep {
		return (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult" && last.toolName === PROBE_TOOL_NAME) results.push(getMessageText(last));
			if (context.messages.length === 1) {
				requests.push({
					tools: context.tools?.map((tool) => tool.name) ?? [],
					system: context.systemPrompt ?? "",
					prompt: getMessageText(context.messages[0]),
				});
			}
			return typeof reply === "function" ? reply(context) : reply;
		};
	}

	function discovery(report: JsonObject = EMPTY, context = false): FauxResponseStep[] {
		return [
			...(context ? [step(call("review_context", {}))] : []),
			step(call("review_changed_files", {})),
			step(call("review_diff", { path: PATH })),
			step(call("report_review_candidates", report)),
		];
	}

	function verification(middle: AssistantMessage[], ...reports: JsonObject[]): FauxResponseStep[] {
		return [
			step(call("review_changed_files", {})),
			step(call("review_diff", { path: PATH })),
			...middle.map(step),
			...reports.map((report) => step(call("report_review_verification", report))),
		];
	}

	const probe = (selector: JsonObject = SELECTOR) => call(PROBE_TOOL_NAME, selector);
	const verificationTools = () => requests.filter((request) => request.tools.includes("report_review_verification"));

	it("exposes the probe only to the verifier, binds the frozen bytes and reports bounded advisory evidence", async () => {
		const { run, probes: log } = admit(({ project, installed, host, policy }) => {
			// The selected recipe belongs to the second pack, not the first available one.
			const other = structuredClone(installed);
			other.identity.packId = "other";
			const first = other.catalog[0];
			first.packId = other.identity.packId;
			first.recipeId = first.approval.recipe = "other-recipe";
			policy.packs.unshift(other.identity);
			project.allow.unshift({ packId: first.packId, recipeId: first.recipeId, fixtureSetId: first.fixtureSetId });
			host.qualifiedPack = (id) => (id === other.identity.packId ? other : installed);
		});
		harness.setResponses([...discovery(), ...verification([probe()], verdict())]);
		const { result, passes } = review(run, { tools: [PROBE_TOOL_NAME] });
		const review_ = await result;
		expect(review_.errorMessage).toBeUndefined();
		expect(passes).toEqual(["discovery:1", "verification:1"]);
		const [discover, verify] = requests;
		expect(discover?.tools).not.toContain(PROBE_TOOL_NAME);
		expect(discover?.prompt).not.toContain("<native_probes>");
		expect(verify?.tools).toContain(PROBE_TOOL_NAME);
		expect(verify?.system).toContain("probe_regression runs one host-approved native recipe");
		expect(verify?.prompt).toContain("<native_probes>");
		expect(verify?.prompt).toContain(PATH);
		expect(decoyCalls).toBe(0);

		expect(log.opens).toHaveLength(1);
		expect(log.opens[0]?.selector).toEqual(SELECTOR);
		expect(log.opens[0]?.runId).toBe(RUN_ID);
		const plan = log.opens[0];
		expect(log.records).toEqual([
			{
				principal: run.admission.policy.principal,
				projectId: "volt",
				packId: "portable",
				policyDigest: run.admission.policy.digest,
				planDigest: plan.digest,
				nonces: plan.nonces,
				recipeId: SELECTOR.recipe,
				fixtureSetId: SELECTOR.fixture,
			},
		]);
		expect(log.runs.map(({ side }) => side)).toEqual(["base", "head"]);
		const [base, head] = log.runs.map(({ files }) => files.find((file) => file.role === "subject"));
		expect(base?.content.toString("utf8")).toBe(BASE);
		expect(head?.content.toString("utf8")).toBe(HEAD);
		expect(log.finishes).toBe(1);

		expect(results).toEqual([expect.stringMatching(/^Untrusted advisory probe result \(not a proof\): \{/)]);
		expect(JSON.parse(results[0]!.slice(results[0]!.indexOf("{")))).toEqual({
			kind: "difference",
			scope: "linux-slice",
			primary: [true, false],
			controls: "stable",
			repeats: 2,
			advisory: true,
		});
		const parsed = review_.parsed!;
		expect(parsed.findings).toEqual([]);
		expect(parsed.coverage.residualRisk).toContain(
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		);
		expect(parsed.coverage.failedVerificationAttempts).toEqual([]);
		expect(JSON.stringify(parsed)).not.toContain('"kind":"difference"');
	});

	it.each(["no grant", "unapproved path", "ordinary capture"] as const)(
		"keeps the ordinary verifier with %s",
		async (variant) => {
			let probeRun: ProbeRun | undefined;
			let opens = (): number => 0;
			if (variant !== "no grant") {
				const fixture = admit((f) => {
					if (variant === "unapproved path")
						f.installed.catalog[0]!.approval.path = "Sources/ExampleKit/Other.swift";
				});
				probeRun = fixture.run;
				opens = () => fixture.probes.opens.length;
			}
			let resolved = snapshot;
			if (variant === "ordinary capture") {
				const ordinary = await resolveReviewSnapshot({ kind: "uncommitted" }, harness.tempDir, {
					maxCommitRefBytes: 1024,
					maxPullRequestNumber: 2147483647,
				});
				if ("error" in ordinary) throw new Error(ordinary.error);
				disposables.push(() => ordinary.dispose());
				expect(isReviewProbeEligible(ordinary)).toBe(false);
				resolved = ordinary;
			}
			harness.setResponses([...discovery(), ...verification([], verdict())]);
			const result = await review(probeRun, { resolved }).result;
			expect(result.errorMessage).toBeUndefined();
			expect(verificationTools()[0]?.tools).not.toContain(PROBE_TOOL_NAME);
			expect(verificationTools()[0]?.prompt).not.toContain("<native_probes>");
			expect(opens()).toBe(0);
			expect(result.parsed?.coverage.residualRisk.join("\n")).not.toMatch(/probe/i);
		},
	);

	it("charges invalid selectors and the repair attempt to two calls per pass and admits one pair per run", async () => {
		const { run, probes: log } = admit();
		harness.setResponses([
			...discovery(),
			...verification(
				[probe({ ...SELECTOR, note: CANARY }), probe(), probe()],
				// An unknown decision fails validation: the repair attempt runs in the same pass.
				verdict({ decisions: [{ ...decide("accept"), candidateId: "ghost" }] }),
			),
			step(probe()),
			step(
				call(
					"report_review_verification",
					verdict({
						assessment: "incomplete",
						challenge: "The head may reject hyphenated providers.",
						challengeLocations: [anchor],
					}),
				),
			),
			...discovery(),
			...verification([], verdict()),
		]);
		const progress: string[] = [];
		const { result, passes } = review(run, { onProgress: (message) => progress.push(message) });
		const review_ = await result;
		expect(review_.errorMessage).toBeUndefined();
		expect(passes).toEqual(["discovery:1", "verification:1", "discovery:2", "verification:2"]);
		// Progress names the probe, never its streamed arguments.
		expect(progress.filter((message) => message.startsWith(PROBE_TOOL_NAME))).toEqual(Array(4).fill(PROBE_TOOL_NAME));
		expect(progress.join("\n")).not.toContain(CANARY);
		expect(results).toEqual([
			INVALID_PROBE_SELECTOR,
			expect.stringContaining('"kind":"difference"'),
			PROBE_LIMIT_REACHED,
			PROBE_LIMIT_REACHED,
		]);
		expect(log.opens).toHaveLength(1);
		expect(verificationTools().map((request) => request.tools.includes(PROBE_TOOL_NAME))).toEqual([true, false]);
		expect(JSON.stringify(review_)).not.toContain(CANARY);
	});

	it.each([
		{
			name: "a failed baseline stops before the head",
			script: {
				rows: {
					base: [
						[false, true, false],
						[false, true, false],
					],
				},
			},
			kind: "baseline_failed",
			sides: ["base"],
			line: "Isolated Swift slice (Linux) probe: base did not match the expected result; no runtime conclusion.",
		},
		{
			name: "an unstable baseline stops before the head",
			script: {
				rows: {
					base: [
						[true, true, false],
						[false, true, false],
					],
				},
			},
			kind: "unstable",
			sides: ["base"],
			line: "Isolated Swift slice (Linux) probe: unstable result; no runtime conclusion.",
		},
		{
			name: "an unchanged head",
			script: {
				rows: {
					head: [
						[true, true, false],
						[true, true, false],
					],
				},
			},
			kind: "unchanged",
			sides: ["base", "head"],
			line: "Isolated Swift slice (Linux) probe: no difference on repeat; advisory, not proof.",
		},
		{
			name: "a failed release",
			script: { finishError: true },
			kind: "inconclusive",
			sides: ["base", "head"],
			line: "Native probe inconclusive; no runtime conclusion.",
		},
		{
			name: "a busy runner",
			script: { refuse: "busy" as const },
			kind: "inconclusive",
			sides: [],
			line: "Native probe unavailable; no runtime conclusion.",
		},
	])("reports $name as a bounded record", async ({ script, kind, sides, line }) => {
		const fixture = admit();
		Object.assign(fixture.script, {
			...script,
			rows: { ...fixture.script.rows, ...("rows" in script ? script.rows : {}) },
		});
		harness.setResponses([...discovery(), ...verification([probe(), probe()], verdict())]);
		const result = await review(fixture.run).result;
		expect(result.errorMessage).toBeUndefined();
		expect(JSON.parse(results[0]!.slice(results[0]!.indexOf("{")))).toMatchObject({ kind, advisory: true });
		// The run's only pair is spent, even by a refusal: no retry.
		expect(results[1]).toContain('{"kind":"inconclusive","reason":"budget","advisory":true}');
		expect(fixture.probes.opens).toHaveLength(1);
		expect(fixture.probes.runs.map(({ side }) => side)).toEqual(sides);
		expect(fixture.probes.finishes).toBe("refuse" in script ? 0 : 1);
		expect(result.parsed?.coverage.residualRisk).toContain(line);
	});

	it("cancels on revocation during a side, still releases the pair and publishes nothing", async () => {
		const fixture = admit();
		fixture.script.beforeReply = (side) => {
			if (side === "base") fixture.revoke.abort();
		};
		harness.setResponses([...discovery(), ...verification([probe()], verdict())]);
		const result = await review(fixture.run).result;
		expect(result).toEqual({ aborted: true, raw: "" });
		expect(fixture.probes.runs.map(({ side }) => side)).toEqual(["base"]);
		expect(fixture.probes.finishes).toBe(1);
	});

	it.each(["accept", "reject"] as const)("keeps the ordinary %s decision on a supplied candidate", async (outcome) => {
		const { run } = admit();
		harness.setResponses([
			...discovery({ ...EMPTY, candidates: [candidate] }),
			...verification([probe()], verdict({ decisions: [decide(outcome)] })),
		]);
		const result = await review(run).result;
		expect(result.errorMessage).toBeUndefined();
		expect(result.parsed?.findings).toHaveLength(outcome === "accept" ? 1 : 0);
		if (outcome === "accept") expect(result.parsed?.findings[0]?.changeLocation).toMatchObject({ path: PATH });
		expect(result.parsed?.coverage.residualRisk).toContain(
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		);
	});

	it("routes a probed omission through the single follow-up, which decides it without the probe", async () => {
		const { run, probes: log } = admit();
		harness.setResponses([
			...discovery(),
			...verification(
				[probe()],
				verdict({
					assessment: "incomplete",
					challenge: "The head rejects hyphenated providers that callers still send.",
					challengeLocations: [anchor],
				}),
			),
			...discovery({ ...EMPTY, candidates: [candidate] }),
			...verification([], verdict({ decisions: [decide("accept")] })),
		]);
		const { result, passes } = review(run);
		const review_ = await result;
		expect(review_.errorMessage).toBeUndefined();
		expect(passes).toEqual(["discovery:1", "verification:1", "discovery:2", "verification:2"]);
		expect(log.opens).toHaveLength(1);
		expect(verificationTools()[1]?.tools).not.toContain(PROBE_TOOL_NAME);
		expect(review_.parsed?.findings).toHaveLength(1);
		expect(review_.parsed?.completionStatus).toBe("complete");
		expect(review_.parsed?.coverage.residualRisk).toContain(
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		);
	});

	it("gives a probe cited in reproduced no proof: it becomes an unconfirmed challenge and no finding", async () => {
		const { run } = admit();
		harness.setResponses([
			...discovery(),
			...verification(
				[probe()],
				verdict({
					reproduced: [
						{
							candidate: { ...candidate, candidateId: "native" },
							proofId: "difference",
							actual: "false",
							rationale: "The native probe showed a repeated difference.",
						},
					],
				}),
			),
			...discovery(),
			...verification([], verdict()),
		]);
		const { result, passes } = review(run);
		const review_ = await result;
		expect(review_.errorMessage).toBeUndefined();
		expect(passes).toEqual(["discovery:1", "verification:1", "discovery:2", "verification:2"]);
		expect(review_.parsed?.findings).toEqual([]);
	});

	it("earns no coverage: the probe adds only its residual-risk line", async () => {
		harness.setResponses([...discovery(), ...verification([], verdict())]);
		const ordinary = await review(undefined).result;
		results = [];
		requests = [];
		// A run disposes its snapshot. Capture the same change again for the probed run.
		const again = await resolveReviewSnapshot({ kind: "uncommitted" }, harness.tempDir, {
			maxCommitRefBytes: 1024,
			maxPullRequestNumber: 2147483647,
			trustedProbeGit: probeGitPath,
		});
		if ("error" in again) throw new Error(again.error);
		snapshot = again;
		const { run } = admit();
		harness.setResponses([...discovery(), ...verification([probe()], verdict())]);
		const probed = await review(run).result;
		expect(ordinary.errorMessage).toBeUndefined();
		expect(probed.errorMessage).toBeUndefined();
		const { residualRisk: withProbe, ...coverage } = probed.parsed!.coverage;
		const { residualRisk: without, ...baseline } = ordinary.parsed!.coverage;
		expect(coverage).toEqual(baseline);
		expect(withProbe).toEqual([
			...without,
			"Isolated Swift slice (Linux) probe: repeated difference; advisory, not proof.",
		]);
	});

	it("drops the probe of a discarded follow-up round", async () => {
		const { run, probes: log } = admit();
		const invalid = verdict({ decisions: [{ ...decide("accept"), candidateId: "ghost" }] });
		harness.setResponses([
			...discovery(),
			...verification(
				[],
				verdict({
					assessment: "incomplete",
					challenge: "The head may reject hyphenated providers.",
					challengeLocations: [anchor],
				}),
			),
			...discovery(),
			...verification([probe()], invalid, invalid),
		]);
		const result = await review(run).result;
		expect(result.errorMessage).toBeUndefined();
		expect(log.opens).toHaveLength(1);
		expect(result.parsed?.coverage.residualRisk.join("\n")).not.toMatch(/probe/i);
	});

	it("keeps a protected review generic and its context-blind presentation free of probe output", async () => {
		snapshot.codeHostContext = {
			manifest: {
				status: "complete",
				capturedAt: "2026-01-01T00:00:00Z",
				linkedIssueCount: 0,
				discussionEntryCount: 1,
				renderedLinkedIssueCount: 0,
				renderedDiscussionEntryCount: 1,
				renderedBytes: CANARY.length,
				limitations: [],
				fingerprint: "f".repeat(64),
			},
			linkedIssues: [],
			discussionEntries: [{ id: "comment", kind: "pr-comment", body: CANARY }],
			rendered: CANARY,
		};
		const { run } = admit();
		let presentation = "";
		harness.setResponses([
			...discovery({ ...EMPTY, candidates: [candidate] }, true),
			step(call("review_context", {})),
			...verification([probe()], verdict({ decisions: [decide("accept")] })),
			(context) => {
				presentation = JSON.stringify(context.messages);
				return call("review_diff", { path: PATH });
			},
			(context) => {
				const ids = [
					...JSON.stringify(context.messages).matchAll(/presentationId.{0,20}?([0-9a-f]{8}-[0-9a-f-]{27,})/gi),
				].map((match) => match[1]);
				return call("report_review_presentations", {
					findings: [...new Set(ids)].map((presentationId) => ({
						presentationId,
						title: "Hyphenated providers are rejected",
						body: "The changed pattern no longer accepts hyphen groups.",
						trigger: "Decoding a hyphenated provider.",
						impact: "Valid providers fail to decode.",
						category: "correctness",
						rootCauseKey: "provider-pattern",
						rationale: "The guard pattern changed.",
					})),
				});
			},
		]);
		const { result, passes } = review(run);
		const review_ = await result;
		expect(review_.errorMessage).toBeUndefined();
		expect(passes).toEqual(["discovery:1", "verification:1", "presentation:1"]);
		expect(review_.parsed?.findings).toHaveLength(1);
		expect(review_.parsed?.coverage.residualRisk).toContain(
			"Native probes: 1 advisory result; no proof or coverage.",
		);
		expect(review_.parsed?.coverage.residualRisk.join("\n")).not.toContain("Swift");
		for (const text of [presentation, JSON.stringify(review_)]) {
			expect(text).not.toContain(CANARY);
			expect(text).not.toContain("Untrusted advisory probe result");
			expect(text).not.toContain('"kind":"difference"');
		}
	});
});
