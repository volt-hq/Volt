import { isDeepStrictEqual } from "node:util";
import type { HostedConversation } from "../host/hosted-conversation.ts";
import { resolveConversationProject, resolveConversationProjectTrust } from "../project-trust.ts";
import type { PrepareReviewWorkflowOptions } from "../review.ts";
import type { ReviewSnapshot } from "../review-snapshot.ts";
import { ConversationSessionWriter } from "../session-writer.ts";
import { ProjectTrustStore } from "../trust-manager.ts";
import { type ProbeHost, type ProbePolicy, resolveProbePolicy } from "./policy.ts";
import type { ProbeRunner } from "./runner.ts";

export interface ProbeStart {
	readonly profile: "local" | "remote";
	readonly host: ProbeHost;
	readonly revoked: AbortSignal;
	readonly authority?: () => "revoked" | "workspace_unregistered" | undefined;
}

interface Origin extends ProbeStart {
	readonly conversation: HostedConversation;
}

// Symbols cannot cross the wire. A symbol with the same description cannot redeem an origin.
const origins = new WeakMap<symbol, Origin>();

/** Only the authenticated built-in review service issues origins, never the shared review API. */
export function issueReviewOrigin(conversation: HostedConversation, start: ProbeStart): symbol {
	const token = Symbol("review origin");
	origins.set(token, { ...start, conversation });
	return token;
}

export interface ProbeAdmission {
	readonly runId: string;
	readonly policy: ProbePolicy;
	readonly revision: Readonly<
		Pick<ReviewSnapshot["identity"], "baseTree" | "headTree" | "baseCommit" | "mergeBaseCommit" | "headCommit">
	>;
	readonly writer: ConversationSessionWriter;
	readonly revoked: AbortSignal;
	readonly attached: (signal: AbortSignal) => boolean;
	readonly current: () => boolean;
	readonly runner: ProbeRunner;
}

/** Reserve the origin before asynchronous preparation. A different trust mapping after resolution is not consent. */
export function prepareProbeAdmission(token: symbol, options: PrepareReviewWorkflowOptions) {
	const start = origins.get(token);
	origins.delete(token);
	if (!start || options.parentRunId !== undefined || options.previousRunId !== undefined) return;
	const { conversation, host, profile } = start;
	let runner: ProbeRunner | undefined;
	let git: string | undefined;
	try {
		runner = host.runner();
		git = host.git();
	} catch {
		// A host without a usable runner or Git leaves ordinary review unchanged.
		return;
	}
	if (!runner || !git) return;
	const { session } = conversation;
	const { sessionManager, sessionWriter: writer, settingsManager } = session;
	if (
		sessionManager !== options.sessionManager ||
		settingsManager !== options.settingsManager ||
		!(writer instanceof ConversationSessionWriter)
	)
		return;
	const { agentDir } = conversation.services;
	const cwd = options.cwd;
	const sessionId = sessionManager.getSessionId();
	const generation = sessionManager.getSessionRef()?.sessionGeneration;
	const sourceCurrent = () =>
		!conversation.closed &&
		session.sessionWriter === writer &&
		sessionManager.getSessionId() === sessionId &&
		sessionManager.getSessionRef()?.sessionGeneration === generation;
	const { trustPath, projectCwd } = resolveConversationProject(agentDir, cwd);
	if (!trustPath) return;
	const trusted = () => {
		if (
			!sourceCurrent() ||
			start.revoked.aborted ||
			start.authority?.() !== undefined ||
			!settingsManager.isProjectTrusted()
		)
			return false;
		const mapping = resolveConversationProject(agentDir, cwd);
		if (mapping.trustPath !== trustPath || mapping.projectCwd !== projectCwd) return false;
		const decisions = host.decisions();
		if (!resolveConversationProjectTrust(agentDir, cwd, decisions)) return false;
		// An empty project needs no resource trust. It still needs an affirmative native trust subject.
		const decision = decisions.get(trustPath);
		if (decision !== undefined) return decision === true;
		const saved = new ProjectTrustStore(agentDir).getEntry(trustPath);
		return saved?.path === trustPath && saved.decision;
	};
	let redeemed = false;
	/** Capture with `git` first. The caller redeems only a probe-eligible snapshot. */
	const admit = (runId: string, snapshot: Pick<ReviewSnapshot, "root" | "identity">): ProbeAdmission | undefined => {
		if (redeemed) return;
		redeemed = true;
		const { root, identity } = snapshot;
		const { baseTree, headTree, baseCommit, mergeBaseCommit, headCommit } = identity;
		const read = () => {
			try {
				if (trusted()) return resolveProbePolicy(host, profile, root, trustPath);
			} catch {
				// Unreadable trust state disables native permission without changing ordinary review.
				return undefined;
			}
		};
		const policy = read();
		if (!policy) return;
		return Object.freeze({
			runId,
			policy,
			writer,
			revoked: start.revoked,
			runner,
			attached: (signal: AbortSignal) => sourceCurrent() && session.work.isAttached(runId, signal),
			revision: Object.freeze({ baseTree, headTree, baseCommit, mergeBaseCommit, headCommit }),
			current: () => {
				const latest = read();
				return (
					latest?.digest === policy.digest &&
					latest.platform === policy.platform &&
					isDeepStrictEqual(latest.permissions, policy.permissions)
				);
			},
		});
	};
	return { git, admit };
}
