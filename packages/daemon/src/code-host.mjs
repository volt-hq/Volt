// Trusted source adapter. The device never chooses a provider, remote, URL,
// executable or credential. Rust owns the stream, paths, grant and audit.
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
	ISSUE_LIST_MAX_ITEMS,
	RpcListIssuesResponseSchema,
	RpcMergePullRequestResponseSchema,
	RpcReviewRefsResponseSchema,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { describeCodeHost, resolveCodeHostProvider } from "./src/core/code-host/index.ts";
import { issueLabel } from "./src/core/code-host/issue-label.ts";
import { listReviewRefs } from "./src/core/protocol/intents/review.ts";
import { resolveIrohRemoteWorkspaceProjectTrusted } from "./src/core/remote/iroh/host-policy.ts";
import { createIrohRemoteProjectionSanitizer } from "./src/core/remote/iroh/sanitizer.ts";
import { ProjectTrustStore } from "./src/core/trust-manager.ts";
import { getPrReviewGitEnvironment } from "./src/utils/pr-review-git-policy.ts";

process.execArgv = ["--conditions=volt-source"];
const agent = process.env.VOLT_CODING_AGENT_DIR;
const lines = createInterface({ input: process.stdin, terminal: false });
const requests = lines[Symbol.asyncIterator]();
const closed = new AbortController();
lines.once("close", () => closed.abort());
const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(30_000)]);
const input = JSON.parse((await requests.next()).value);
const { workspace, workspaceName, cwd, operation } = input;
const sanitizer = createIrohRemoteProjectionSanitizer({
	workspacePath: workspace,
	additionalRedactedPaths: [join(agent, "worktrees"), cwd],
});

function project(schema, answer) {
	const validator = Compile(schema);
	const safe = sanitizer.sanitizeValue(answer);
	if (!validator.Check(answer) || !validator.Check(safe) || safe.workspaceName !== workspaceName) {
		throw new Error("Invalid code host response");
	}
	return safe;
}

function issue(item) {
	const result = { number: item.number, title: item.title, url: item.url };
	for (const key of ["author", "updatedAt", "commentCount", "viewerIsAuthor", "viewerIsAssigned"]) {
		if (item[key] !== undefined) result[key] = item[key];
	}
	if (item.labels !== undefined) result.labels = item.labels.map(({ name, color }) => issueLabel(name, color));
	if (item.assignees !== undefined) result.assignees = [...item.assignees];
	return result;
}

async function issues(provider) {
	if (!provider?.listOpenIssues) return { error: "unsupported" };
	const listed = await provider.listOpenIssues({ cwd, limit: ISSUE_LIST_MAX_ITEMS, signal });
	signal.throwIfAborted();
	if (!listed.ok) {
		switch (listed.reason) {
			case "not_authenticated":
			case "issues_disabled": return { error: listed.reason };
			case "unsupported_repository":
			case "repository_ambiguous": return { error: "unsupported" };
			default: return { error: "failed" };
		}
	}
	return project(RpcListIssuesResponseSchema, {
		workspaceName, provider: provider.id, codeHost: describeCodeHost(provider), repository: listed.repository,
		...(listed.viewer === undefined ? {} : { viewer: { login: listed.viewer.login } }),
		issues: listed.issues.map(issue), truncated: listed.truncated,
		...(listed.openCount === undefined ? {} : { openCount: listed.openCount }),
	});
}

async function merge(provider) {
	if (!provider?.mergePullRequest) return { error: "unsupported_repository" };
	// Reauthorize after resolution, immediately before invoking the provider.
	// EOF during its preflight aborts it; once it mutates, await the outcome.
	process.stdout.write("ready\n");
	if ((await requests.next()).value !== "proceed") throw new Error("Merge not authorized");
	signal.throwIfAborted();
	const number = Number(input.number);
	const merged = await provider.mergePullRequest({ cwd, number, method: input.method, headRefOid: input.headRefOid, signal });
	if (merged.ok !== true) return { error: merged.reason };
	try {
		return project(RpcMergePullRequestResponseSchema, { workspaceName, repository: merged.repository, number, merged: true });
	} catch {
		return { merged: true }; // Record what happened, but do not offer an invalid answer.
	}
}

async function run() {
	if (await realpath(cwd) !== cwd) throw new Error("Source changed");
	if (operation === "review_refs") {
		const projectTrusted = resolveIrohRemoteWorkspaceProjectTrusted(
			{ path: workspace },
			{ resourcesRoot: input.resourcesRoot, trustStore: new ProjectTrustStore(agent) },
		);
		// The completion reader runs local Git with process.env. Keep it on
		// the selected repository, offline and without signature helpers.
		process.env = {
			...getPrReviewGitEnvironment("local"),
			VOLT_CODING_AGENT_DIR: agent,
			GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "log.showSignature", GIT_CONFIG_VALUE_0: "false",
		};
		const refs = await listReviewRefs({ cwd, projectTrusted }, { name: "remote", grant: input.grant });
		signal.throwIfAborted();
		return project(RpcReviewRefsResponseSchema, { workspaceName, ...refs });
	}
	const resolved = await resolveCodeHostProvider({ cwd, numbered: true, signal });
	signal.throwIfAborted();
	const provider = resolved.ok ? resolved.provider : undefined;
	if (operation === "issues") return issues(provider);
	if (operation === "merge_pull_request") return merge(provider);
	throw new Error("Unsupported code host operation");
}

try {
	process.stdout.write(JSON.stringify(await run()));
} finally {
	lines.close();
	process.stdin.destroy();
}
