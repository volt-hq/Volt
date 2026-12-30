import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcListIssuesResponseSchema, RpcReviewRefsResponseSchema } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { describe, expect, it, type TestContext } from "vitest";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { createPrReviewGitSeed } from "./suite/pr-review-git-fixture.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "./utilities/daemon-phone.ts";

const merge = "merge_pull_request";
const unfenced = { expectedOrdinal: null };
const selector = { workingDirectory: "app" };

async function fixture(onTestFinished: TestContext["onTestFinished"], folder = "app") {
	const harness = await createDaemonHarness({
		implementation: "rust",
		restartable: true,
		loopbackIroh: true,
		remote: { pullRequestDiscovery: false },
	});
	onTestFinished(() => harness.dispose());
	const source = join(harness.workspacePath, folder);
	const remote = join(harness.agentDir, "remote.git").replaceAll("\\", "/");
	const seed = createPrReviewGitSeed("base\n", "PR head");
	let head: string;
	try {
		({ head } = seed.copyTo(source, remote));
	} finally {
		seed.dispose();
	}
	execFileSync("git", ["remote", "add", "origin", remote], { cwd: source, windowsHide: true });
	writeFileSync(join(remote, "head-oid"), head);
	writeFileSync(join(remote, "merge"), "ready");
	harness.workerEnv.VOLT_TEST_REVIEW_REMOTE = remote;
	harness.workerEnv.GIT_ALLOW_PROTOCOL = "file";
	harness.workerEnv.NODE_OPTIONS = `--import=${new URL("./fixtures/daemon-review-preload.mjs", import.meta.url).href}`;
	await harness.restart("clean");
	const paired = await pairPhone(harness);
	onTestFinished(() => paired.close());
	const input = { ...(folder ? { workingDirectory: folder } : {}), number: "414", method: "squash", headRefOid: head };
	const audit = () => harness.audit().filter((event) => event.type === "pull_request_merged");
	return { harness, paired, source, remote, input, audit };
}

async function open(paired: PairedPhone, purpose: "review" | "code_host" | "manage_worktrees") {
	const stream = await paired.openWorkspace(
		purpose === "review" ? "workspaceDiscovery" : "workspaceManagement",
		purpose,
	);
	if (!stream.phone) throw new Error(JSON.stringify(stream.handshake));
	await stream.phone.hello();
	return stream.phone;
}

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust Iroh code host", () => {
	it("lists only issue display fields and cancels a revoked read", async ({ onTestFinished }) => {
		const { harness, paired, remote } = await fixture(onTestFinished);
		const reader = await pairPhone(harness, { access: "review" });
		onTestFinished(() => reader.close());
		const review = await open(reader, "review");
		const management = await open(paired, "code_host");
		for (const name of ["issues", "review_refs"]) {
			expect(await management.query(name)).toMatchObject({ type: "query_error", reason: { code: "unavailable" } });
			for (const params of [
				{ number: "414" },
				{ workingDirectory: "../app" },
				{ ...selector, sourceWorktreeId: "x" },
			]) {
				expect(await review.query(name, params)).toMatchObject({
					type: "query_error",
					reason: { code: "invalid_input" },
				});
			}
		}
		expect(await review.query("review_refs")).toMatchObject({
			data: { baseBranches: [], commits: [], truncated: false },
		});
		const result = await review.query("issues", selector);
		const schema = Compile(RpcListIssuesResponseSchema);
		if (result.type !== "result" || !schema.Check(result.data)) throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({
			workspaceName: harness.workspaceName,
			provider: "github",
			repository: "example/project",
			openCount: 1,
			truncated: false,
			issues: [
				{ number: 505, title: "Issue /workspace", assignees: ["bob"], commentCount: 2, viewerIsAssigned: true },
			],
		});
		expect(result.data.viewer).toEqual({ login: "bob" });
		expect(result.data.issues[0]!.labels).toEqual([{ name: "bug", color: "F0a0b1" }, { name: "help" }]);
		expect(JSON.stringify(result)).not.toMatch(/private|remote\.git/);
		writeFileSync(join(remote, "issues"), "large");
		const large = await review.query("issues", selector);
		if (large.type !== "result" || !schema.Check(large.data)) throw new Error("Invalid large issue list");
		expect(large.data.issues).toHaveLength(100);
		expect(large.data.truncated).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(65_536);
		for (const [mode, suffix] of [
			["issues_disabled", "disabled"],
			["not_authenticated", "not_authenticated"],
			["repository_ambiguous", "unsupported"],
			["failed", "failed"],
		] as const) {
			writeFileSync(join(remote, "issues"), mode);
			expect(await review.query("issues", selector)).toMatchObject({
				type: "query_error",
				reason: { code: "failed", message: `issue_list_${suffix}` },
			});
		}
		writeFileSync(join(remote, "issues"), "hold");
		review.send({ type: "query", queryId: "held", query: "issues", params: selector });
		await expect.poll(() => existsSync(join(remote, "issues-started"))).toBe(true);
		// A blocked provider must not hold the next catalog read on the same stream.
		expect(await review.query("review_refs")).toMatchObject({
			type: "result",
			data: { baseBranches: [], commits: [], truncated: false },
		});
		expect(review.frames.some((f) => "queryId" in f && f.queryId === "held")).toBe(false);
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: reader.nodeId })).toMatchObject({
			type: "ok",
		});
		await expect.poll(() => existsSync(join(remote, "issues-cancelled"))).toBe(true);
		expect(review.frames).not.toContainEqual(expect.objectContaining({ type: "result", queryId: "held" }));
	}, 60_000);

	it("uses conversation trust and control for commit visibility, including managed worktrees", async ({
		onTestFinished,
	}) => {
		const { harness, paired } = await fixture(onTestFinished, "");
		// The isolated HOME can make an ancestor's .agents/skills project resources.
		const trust = new ProjectTrustStore(harness.agentDir);
		trust.set(harness.workspacePath, true);
		const review = await open(paired, "review");
		const result = await review.query("review_refs");
		if (result.type !== "result" || !Compile(RpcReviewRefsResponseSchema).Check(result.data))
			throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({ baseBranches: ["main", "topic"], commits: [{ subject: "base" }] });
		const created = await harness.control.request({
			type: "worktree_create",
			workspaceName: harness.workspaceName,
			worktreeName: "topic-copy",
			baseRef: "topic",
		});
		if (created.type !== "worktree_result") throw new Error(JSON.stringify(created));
		const source = { sourceWorktreeId: created.worktree.id };
		mkdirSync(join(created.worktree.path, ".volt"), { recursive: true });
		writeFileSync(join(created.worktree.path, ".volt", "settings.json"), "{}");
		trust.set(harness.workspacePath, false);
		expect(await review.query("review_refs", source)).toMatchObject({ data: { commits: [] } });
		trust.set(harness.workspacePath, true);
		expect(await review.query("review_refs", source)).toMatchObject({
			data: { commits: [{ subject: "PR head" }, { subject: "base" }] },
		});
		expect(await review.query("issues", source)).toMatchObject({
			type: "result",
			data: { repository: "example/project" },
		});
		expect(await review.query("review_refs", { sourceWorktreeId: "missing" })).toMatchObject({
			type: "query_error",
			reason: { code: "failed", message: "review_refs_failed" },
		});
		expect(
			await harness.control.request({
				type: "client_access_update",
				clientNodeId: paired.nodeId,
				expectedRevision: 1,
				allowedTools: [],
				rpcCapabilities: ["conversation.observe.v1"],
			}),
		).toMatchObject({ type: "client_access_updated" });
		const observe = await open(paired, "review");
		expect(await observe.query("review_refs")).toMatchObject({
			data: { baseBranches: expect.arrayContaining(["main"]), commits: [] },
		});
		expect((await harness.status()).workers).toEqual([]);
	}, 60_000);

	it("offers merge methods only with write access, validates input and audits the provider outcome", async ({
		onTestFinished,
	}) => {
		const { harness, paired, remote, source, input, audit } = await fixture(onTestFinished);
		const reader = await pairPhone(harness, { access: "review" });
		onTestFinished(() => reader.close());
		expect((await reader.openWorkspace("workspaceManagement", "code_host")).handshake).toMatchObject({
			success: false,
			error: "rpc_capability_denied: code_host.write.v1",
		});
		const limited = await open(reader, "review");
		const read = await limited.query("pull_requests", selector);
		expect(read.type).toBe("result");
		expect(JSON.stringify(read)).not.toContain("mergeMethods");
		const review = await open(paired, "review");
		const methods = [{ id: "squash", label: "Squash and Merge" }];
		expect(await review.query("pull_requests", selector)).toMatchObject({
			data: { mergeMethods: methods, pullRequests: [{ mergeMethods: methods }, { number: 400 }] },
		});
		for (const phone of [review, await open(paired, "manage_worktrees")]) {
			expect(await phone.intent(merge, input, unfenced)).toMatchObject({
				type: "rejected",
				reason: { code: "unavailable" },
			});
		}
		const bad = await open(paired, "code_host");
		for (const fields of [
			{ number: "0414" },
			{ headRefOid: "A".repeat(40) },
			{ method: "--force" },
			{ remote: "origin" },
		]) {
			expect(await bad.intent(merge, { ...input, ...fields }, unfenced)).toMatchObject({
				type: "rejected",
				reason: { code: "invalid_input" },
			});
		}
		const marker = join(remote, "merge-request");
		expect(existsSync(marker)).toBe(false);
		expect(audit()).toEqual([]);
		const writer = await open(paired, "code_host");
		const stale = { ...input, headRefOid: "a".repeat(40) };
		const attempt = { ...unfenced, intentId: "stale" };
		const rejected = await writer.intent(merge, stale, attempt);
		expect(rejected).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "pull_request_merge_head_moved" },
		});
		expect(await writer.intent(merge, stale, attempt)).toEqual(rejected);
		const retry = { ...unfenced, intentId: "merge" };
		const accepted = await writer.intent(merge, input, retry);
		expect(accepted).toMatchObject({
			type: "accepted",
			ordinals: [],
			result: { workspaceName: harness.workspaceName, repository: "example/project", number: 414, merged: true },
		});
		expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
			cwd: source,
			number: 414,
			method: "squash",
			headRefOid: input.headRefOid,
		});
		writeFileSync(join(remote, "merge"), "failed");
		expect(await writer.intent(merge, input, retry)).toEqual(accepted);
		expect(await writer.intent(merge, stale, retry)).toMatchObject({
			type: "rejected",
			reason: { code: "conflict" },
		});
		for (const mode of ["failed", "invalid"]) {
			writeFileSync(join(remote, "merge"), mode);
			expect(await writer.intent(merge, input, unfenced)).toMatchObject({
				type: "rejected",
				reason: { code: "failed", message: "pull_request_merge_failed" },
			});
		}
		const details = {
			source: "remote_workspace_management_stream",
			number: 414,
			method: "squash",
			headRefOid: input.headRefOid,
		};
		expect(audit()).toMatchObject([
			{
				success: false,
				error: "pull_request_merge_head_moved",
				details: { ...details, headRefOid: stale.headRefOid },
			},
			{ success: true, workspace: harness.workspaceName, details: { ...details, repository: "example/project" } },
			{ success: false, error: "pull_request_merge_failed", details },
			{ success: true, details },
		]);
		expect(JSON.stringify([writer.frames, audit()])).not.toMatch(/Private provider|remote\.git/);
	}, 60_000);

	it.for(["hold", "sent"])(
		"signals revocation but records the actual merge outcome (%s)",
		{ timeout: 60_000 },
		async (mode, { onTestFinished }) => {
			const { harness, paired, remote, input, audit } = await fixture(onTestFinished);
			const writer = await open(paired, "code_host");
			writeFileSync(join(remote, "merge"), mode);
			writer.send({ type: merge, intentId: "held", input });
			await expect.poll(() => existsSync(join(remote, "merge-request"))).toBe(true);
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
				type: "ok",
			});
			await expect.poll(() => existsSync(join(remote, "merge-cancelled"))).toBe(true);
			await expect
				.poll(audit)
				.toMatchObject([
					mode === "sent" ? { success: true } : { success: false, error: "pull_request_merge_failed" },
				]);
			expect(writer.frames).not.toContainEqual(expect.objectContaining({ type: "accepted", intentId: "held" }));
		},
	);
});
