// The same code-host providers and noninteractive Git policy as a review worker.
// Rust owns admission, paths, leases and V1; this process never writes daemon state.
import { readFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { RpcPrReviewPullRequestSchema } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { findCodeHostProvider, resolveCodeHostProvider } from "./src/core/code-host/index.ts";
import { assertPrReviewCheckout, PR_CHECKOUT_CHANGED } from "./src/core/pr-review-binding.ts";
import { createIrohRemoteProjectionSanitizer } from "./src/core/remote/iroh/sanitizer.ts";
import { findSessionLocation, getDefaultSessionDirPath } from "./src/core/session-manager.ts";
import { runPrReviewGit } from "./src/daemon/pr-review-git.ts";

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

async function run() {
	const { operation, placement, target, id } = input;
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
