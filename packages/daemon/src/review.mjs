// The same code-host providers and noninteractive Git policy as a review worker.
// Rust owns admission, paths, leases and V1; this process never writes daemon state.
import { readFileSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
	PULL_REQUEST_LIST_MAX_ITEMS,
	REPOSITORY_LIST_MAX_ITEMS,
	RpcListPullRequestsResponseSchema,
	RpcListRepositoriesResponseSchema,
	RpcPrReviewPullRequestSchema,
	RpcWorkspaceRepositorySchema,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { describeCodeHost, findCodeHostProvider, resolveCodeHostProvider } from "./src/core/code-host/index.ts";
import { assertPrReviewCheckout, PR_CHECKOUT_CHANGED } from "./src/core/pr-review-binding.ts";
import { isIrohRemoteWorkingDirectory } from "./src/core/remote/iroh/protocol.ts";
import { createIrohRemoteProjectionSanitizer } from "./src/core/remote/iroh/sanitizer.ts";
import { findSessionLocation, getDefaultSessionDirPath } from "./src/core/session-manager.ts";
import { runPrReviewGit } from "./src/daemon/pr-review-git.ts";
import { listWorkspaceDirectories } from "./src/daemon/workspace-directory.ts";

process.execArgv = ["--conditions=volt-source"];
const input = JSON.parse(readFileSync(0, "utf8"));
const signal = AbortSignal.timeout(30_000);
const agent = process.env.VOLT_CODING_AGENT_DIR;

async function git(cwd, args) {
	const result = await runPrReviewGit(args, cwd, { signal });
	if (!result.ok) throw new Error("Review Git operation failed");
	return result.stdout.trim();
}

async function resolve(cwd, number, placement) {
	const provider = placement ? findCodeHostProvider(placement.pullRequest.provider) :
		(await resolveCodeHostProvider({ cwd, number, signal })).provider;
	if (!provider) throw new Error("No review provider");
	const result = await provider.resolvePullRequestCheckout({
		cwd, number, remote: placement?.remote, maxPullRequestNumber: 2147483647, signal,
	});
	if (!result.ok || result.target.pullRequest.provider !== provider.id) throw new Error("No checkout");
	return result.target;
}

function projectList(schema, data) {
	const sanitizer = createIrohRemoteProjectionSanitizer({
		workspacePath: input.workspace,
		additionalRedactedPaths: [join(agent, "worktrees"), ...(input.cwd ? [input.cwd] : [])],
	});
	const safe = sanitizer.sanitizeValue(data);
	if (!Compile(schema).Check(safe)) throw new Error("Invalid list response");
	return safe;
}

async function repositories() {
	const { workspace, workspaceName } = input;
	const listed = await listWorkspaceDirectories(workspace);
	if (!listed.ok) throw new Error("Cannot list workspace");
	const excluded = new Set(input.excluded);
	const folders = listed.directories.map(({ path }) => path).filter((path) =>
		!path.startsWith(".") && isIrohRemoteWorkingDirectory(path) && !excluded.has(join(workspace, path)));
	const sources = [undefined, ...folders.slice(0, 64)];
	const schema = Compile(RpcWorkspaceRepositorySchema);
	async function examine(workingDirectory) {
		const cwd = workingDirectory === undefined ? workspace : join(workspace, workingDirectory);
		if (await realpath(cwd) !== cwd) return;
		const gitEntry = await lstat(join(cwd, ".git"));
		if (!gitEntry.isFile() && !gitEntry.isDirectory()) return;
		const resolved = await resolveCodeHostProvider({ cwd, numbered: true, signal });
		if (!resolved.ok || !resolved.repository) return;
		const { provider, repository } = resolved;
		const entry = {
			...(workingDirectory === undefined ? {} : { workingDirectory }),
			provider: provider.id, codeHost: describeCodeHost(provider), repository: repository.path,
			capabilities: { pullRequests: !!provider.listOpenPullRequests, issues: !!provider.listOpenIssues },
		};
		if (!schema.Check(entry) || /[\u0000-\u001f\u007f]/u.test(entry.repository)) return;
		return { entry, id: repository.canonicalId, rank: workingDirectory === undefined ? 0 : gitEntry.isFile() ? 2 : 1 };
	}
	// Keep directory order independent of Git completion order, including ties.
	const candidates = [];
	for (let i = 0; i < sources.length; i += 8) {
		signal.throwIfAborted();
		const batch = await Promise.all(sources.slice(i, i + 8).map((path) => examine(path).catch(() => undefined)));
		candidates.push(...batch.filter(Boolean));
	}
	signal.throwIfAborted();
	const best = new Map();
	for (const candidate of candidates) {
		if (!best.has(candidate.id) || candidate.rank < best.get(candidate.id).rank) best.set(candidate.id, candidate);
	}
	const chosen = candidates.filter((candidate) => best.get(candidate.id) === candidate);
	const data = {
		workspaceName,
		repositories: chosen.slice(0, REPOSITORY_LIST_MAX_ITEMS).map(({ entry }) => entry),
		truncated: folders.length > 64 || chosen.length > REPOSITORY_LIST_MAX_ITEMS,
	};
	return projectList(RpcListRepositoriesResponseSchema, data);
}

function pick(value, fields) {
	return Object.fromEntries(fields.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

async function pullRequests() {
	const { cwd, workspaceName } = input;
	const resolved = await resolveCodeHostProvider({ cwd, numbered: true, signal });
	if (!resolved.ok || !resolved.provider.listOpenPullRequests) return { error: "unsupported" };
	const { provider } = resolved;
	const listed = await provider.listOpenPullRequests({ cwd, limit: PULL_REQUEST_LIST_MAX_ITEMS, signal });
	if (!listed.ok) {
		switch (listed.reason) {
			case "not_authenticated": return { error: "not_authenticated" };
			case "unsupported_repository":
			case "repository_ambiguous": return { error: "unsupported" };
			default: return { error: "failed" };
		}
	}
	// The host does not serve merges. Never offer methods, even with a write grant.
	const pullRequests = listed.pullRequests.map((item) => {
		const row = pick(item, [
			"number", "title", "url", "headRefName", "isDraft", "author", "updatedAt", "createdAt", "baseRefName",
			"headRefOid", "reviewDecision", "mergeState", "mergeBlocker", "viewerIsAuthor", "viewerReviewRequested",
		]);
		if (item.checks !== undefined) {
			row.checks = pick(item.checks, [
				"state", "totalCount", "passedCount", "pendingCount", "failedCount", "neutralCount", "unknownCount",
			]);
		}
		return row;
	});
	return projectList(RpcListPullRequestsResponseSchema, {
		workspaceName, provider: provider.id, codeHost: describeCodeHost(provider), repository: listed.repository,
		...(listed.viewer === undefined ? {} : { viewer: pick(listed.viewer, ["login", "canMerge"]) }),
		pullRequests, truncated: listed.truncated,
	});
}

async function run() {
	const { operation, placement, target, id } = input;
	if (operation === "repositories") return repositories();
	if (operation === "pull_requests") return pullRequests();
	if (operation === "resolve") {
		if (input.sessionId && await findSessionLocation(getDefaultSessionDirPath(agent), input.sessionId)) {
			return { conflict: true };
		}
		const found = await resolve(input.cwd, input.number);
		const { provider, url, number, title, repository, headRefName, headRefOid } = found.pullRequest;
		const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath: input.workspace, additionalRedactedPaths: [join(agent, "worktrees"), input.cwd] });
		const pullRequest = { provider, url, number, title: sanitizer.sanitizeText(title), repository, headRefName, headRefOid };
		if (!Compile(RpcPrReviewPullRequestSchema).Check(pullRequest)) throw new Error("Invalid PR summary");
		return { pullRequest, repositoryId: found.repository.canonicalId, headRepositoryId: found.headRepository.canonicalId,
			remote: found.remote, remoteUrl: found.remoteUrl, headRef: found.headRef };
	}
	if (operation === "validate") {
		const pr = placement.pullRequest;
		if (await realpath(placement.sourceCwd) !== placement.sourceCwd || await realpath(placement.cwd) !== placement.cwd) {
			return { stale: true };
		}
		const current = await resolve(placement.sourceCwd, String(pr.number), placement);
		if (current.repository.canonicalId !== placement.repositoryId || current.headRepository.canonicalId !== placement.headRepositoryId ||
			current.remote !== placement.remote || current.pullRequest.url !== pr.url || current.pullRequest.headRefOid !== pr.headRefOid) return { stale: true };
		try {
			await assertPrReviewCheckout(placement, placement.cwd, signal);
		} catch (error) {
			if (error.message === PR_CHECKOUT_CHANGED) return { stale: true };
			throw error;
		}
		return { valid: true };
	}
	if (operation === "stage") {
		for (const candidate of input.candidates) {
			try {
				await assertPrReviewCheckout(candidate, candidate.cwd, signal);
				return { reuse: candidate.worktreeId };
			} catch {
				signal.throwIfAborted(); // Leave dirty and stale checkouts alone.
			}
		}
		if (input.atCapacity) return { limit: true };
		const ref = `refs/volt/reviews/${id}/head`;
		// Only the provider supplies the URL and refspec. Never fetch the phone's URL.
		await git(input.root, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--", target.remoteUrl, `+${target.headRef}:${ref}`]);
		return { head: await git(input.root, ["rev-parse", "--verify", `${ref}^{commit}`]) };
	}
	if (operation === "create") {
		// Claim only a fresh directory. Probe filters again inside the new gitdir
		// before populating it (conditional includes may depend on the branch).
		const { sourceCwd, cwd, worktreeId, pullRequest } = placement;
		await mkdir(cwd, { mode: 0o700 });
		if (await realpath(cwd) !== cwd) throw new Error("Checkout moved");
		await git(sourceCwd, ["worktree", "add", "--no-checkout", "-b", `volt/${worktreeId}`, "--", cwd, pullRequest.headRefOid]);
		await git(cwd, ["read-tree", "-m", "-u", "HEAD"]);
		await assertPrReviewCheckout(placement, cwd, signal);
		return { valid: true };
	}
	throw new Error("Unsupported review operation");
}

process.stdout.write(JSON.stringify(await run()));
