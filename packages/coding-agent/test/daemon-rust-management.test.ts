import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";
import { gitFixture } from "./utilities/git-fixture.ts";

const repository = gitFixture((cwd) => {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
	git("init", "-q", "--template=", "--initial-branch=main");
	git("config", "core.hooksPath", "/dev/null");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.test",
		"commit",
		"--allow-empty",
		"--no-gpg-sign",
		"-qm",
		"base",
	);
});

async function fixture(onTestFinished: TestContext["onTestFinished"]) {
	const harness = await createDaemonHarness({
		implementation: "rust",
		loopbackIroh: true,
		remote: { pullRequestDiscovery: false },
	});
	onTestFinished(() => harness.dispose());
	const paired = await pairPhone(harness);
	onTestFinished(() => paired.close());
	const caller = { clientNodeId: paired.nodeId, workspace: harness.workspaceName, timestamp: expect.any(Number) };
	const types = ["worktree_created", "worktree_removed", "workspace_unregistered", "device_log_uploaded"];
	const audit = () => harness.audit().filter((event) => types.includes(event.type));
	return { harness, paired, caller, audit };
}

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust phone management audit", () => {
	it("allows same-id corrections and audits only the admitted operations", async ({ onTestFinished }) => {
		const { harness, paired, audit } = await fixture(onTestFinished);
		const { workspaceName, workspacePath } = harness;
		repository(join(workspacePath, "app"));
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		const registration = (await paired.openWorkspace("workspaceManagement", "unregister_workspace")).phone!;
		await trees.hello();
		await registration.hello();
		const worktreeId = "topic";
		const create = { intentId: "create" };
		const remove = { intentId: "remove" };
		const unregister = { intentId: "unregister" };
		const invalid = { type: "rejected", reason: { code: "invalid_input" } };
		for (const input of [
			{ workingDirectory: "." },
			{ workingDirectory: "app/.GiT/config" },
			{ workingDirectory: "a".repeat(4097) },
			{ workingDirectory: "\u754c".repeat(2731) },
			{ workingDirectory: null },
			{ worktreeName: "UPPER" },
			{ branch: false },
			{ baseRef: 42 },
			{ workspaceName },
		]) {
			expect(await trees.intent("create_worktree", input, create)).toMatchObject(invalid);
		}
		for (const input of [{ worktreeId: "-bad" }, { worktreeId, force: "yes" }, { worktreeId, workspaceName }]) {
			expect(await trees.intent("remove_worktree", input, remove)).toMatchObject(invalid);
		}
		for (const input of [
			{ workspaceName: null },
			{ workspaceName: "" },
			{ workspaceName: "bad\nname" },
			{ workspaceName: "a".repeat(256) },
			{ workspaceName, force: true },
		]) {
			const refused = await registration.intent("unregister_workspace", input, unregister);
			expect(refused).toMatchObject(invalid);
			expect(refused).not.toMatchObject({ reason: { message: "session_mismatch" } });
		}
		expect(audit()).toEqual([]);

		const input = { worktreeName: worktreeId, workingDirectory: "app", branch: "feature/topic", baseRef: "main" };
		const created = await trees.intent("create_worktree", input, create);
		expect(created).toMatchObject({
			type: "accepted",
			result: { worktree: { id: worktreeId, repositoryPath: "app" } },
		});
		expect(await trees.intent("create_worktree", input, create)).toEqual(created);
		const removed = await trees.intent("remove_worktree", { worktreeId }, remove);
		expect(removed).toMatchObject({ type: "accepted" });
		expect(await trees.intent("remove_worktree", { worktreeId }, remove)).toEqual(removed);
		expect(await registration.intent("unregister_workspace", { workspaceName }, unregister)).toMatchObject({
			type: "accepted",
		});
		expect(audit()).toMatchObject([
			{ type: "worktree_created", success: true },
			{ type: "worktree_removed", success: true },
			{ type: "workspace_unregistered", success: true },
		]);
	}, 60_000);

	it("replays and audits host path and Git errors once after admission", async ({ onTestFinished }) => {
		const { harness, paired, audit } = await fixture(onTestFinished);
		repository(harness.workspacePath);
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await trees.hello();
		const cases = [
			// A drive prefix after the first segment and 4096 code points over 4096 UTF-16 units pass the wire schema.
			[{ workingDirectory: "missing/c:repo" }, "invalid_working_directory"],
			[{ workingDirectory: `${"a".repeat(4095)}\u{10000}` }, "invalid_working_directory"],
			[{ branch: "" }, "git_failed"],
			[{ baseRef: "" }, "git_failed"],
		] as const;
		for (const [input, message] of cases) {
			const intent = { intentId: randomUUID() };
			const failed = await trees.intent("create_worktree", input, intent);
			expect(failed).toMatchObject({ type: "rejected", reason: { code: "failed", message } });
			expect(await trees.intent("create_worktree", input, intent)).toEqual(failed);
			expect(await trees.intent("create_worktree", {}, intent)).toMatchObject({ reason: { code: "conflict" } });
		}
		expect(audit()).toMatchObject(cases.map(([, error]) => ({ type: "worktree_created", success: false, error })));
	}, 30_000);

	it("attributes worktree and unregister outcomes only to admitted requests", async ({ onTestFinished }) => {
		const { harness, paired, caller, audit } = await fixture(onTestFinished);
		const { workspacePath, workspaceName } = harness;
		repository(workspacePath);
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		const registration = (await paired.openWorkspace("workspaceManagement", "unregister_workspace")).phone!;
		await trees.hello();
		await registration.hello();
		const confirmation = { intentId: "confirm" };
		expect(await registration.intent("unregister_workspace", {}, confirmation)).toMatchObject({
			type: "rejected",
			reason: { code: "invalid_input" },
		});
		const wrong = await registration.intent("unregister_workspace", { workspaceName: "other" }, confirmation);
		expect(wrong).toMatchObject({ type: "rejected", reason: { code: "invalid_input", message: "session_mismatch" } });
		expect(await registration.intent("unregister_workspace", { workspaceName }, confirmation)).toMatchObject({
			type: "rejected",
			reason: { code: "conflict" },
		});
		expect(await registration.intent("unregister_workspace", { workspaceName: "other" }, confirmation)).toEqual(
			wrong,
		);
		expect(await registration.intent("create_worktree", { worktreeName: "other" })).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable" },
		});
		const reader = await pairPhone(harness, { access: "chat" });
		onTestFinished(() => reader.close());
		const readOnly = (await reader.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await readOnly.hello();
		expect(await readOnly.intent("remove_worktree", { worktreeId: "other" })).toMatchObject({
			type: "rejected",
			reason: { code: "not_allowed" },
		});
		expect(audit()).toEqual([]);

		const worktreeId = "topic";
		const create = { worktreeName: worktreeId };
		const intent = { intentId: "create" };
		const created = await trees.intent("create_worktree", create, intent);
		expect(created).toMatchObject({ type: "accepted" });
		expect(await trees.intent("create_worktree", create, intent)).toEqual(created);
		expect(await trees.intent("create_worktree", create, { ...intent, expectedOrdinal: 1 })).toMatchObject({
			type: "rejected",
			reason: { code: "conflict" },
		});
		expect(await trees.intent("remove_worktree", { worktreeId }, intent)).toMatchObject({
			type: "rejected",
			reason: { code: "conflict" },
		});
		expect(await trees.intent("create_worktree", { ...create, branch: "private-failed-ref" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "worktree_exists" },
		});
		expect(await registration.intent("unregister_workspace", { workspaceName })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "workspace_has_worktrees" },
		});
		expect(await trees.intent("remove_worktree", { worktreeId: "missing" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "worktree_not_found" },
		});
		expect(await trees.intent("remove_worktree", { worktreeId })).toMatchObject({ type: "accepted" });
		expect(await registration.intent("unregister_workspace", { workspaceName })).toMatchObject({ type: "accepted" });
		await Promise.all([registration.ended, trees.ended, readOnly.ended]);
		expect(registration.frames.slice(-2)).toMatchObject([
			{ type: "accepted" },
			{ type: "fatal", code: "workspace_unregistered" },
		]);

		const source = "remote_workspace_management_stream";
		expect(audit()).toEqual([
			{ ...caller, type: "worktree_created", success: true, details: { worktreeId, branch: "volt/topic", source } },
			{ ...caller, type: "worktree_created", success: false, error: "worktree_exists", details: { source } },
			{
				...caller,
				type: "workspace_unregistered",
				success: false,
				error: "workspace_has_worktrees",
				details: { source, worktreeCount: 1, worktreeIds: [worktreeId] },
			},
			{
				...caller,
				type: "worktree_removed",
				success: false,
				error: "worktree_not_found",
				details: { source, worktreeId: "missing", force: false },
			},
			{
				...caller,
				type: "worktree_removed",
				success: true,
				details: { source, worktreeId, force: false, stoppedRuntimeCount: 0 },
			},
			{
				...caller,
				type: "workspace_unregistered",
				success: true,
				details: { source, closedStreamCount: 2, stoppedRuntimeCount: 0 },
			},
		]);
	}, 60_000);

	it("charges reads separately from management intents and gives a bounded retry hint", async ({ onTestFinished }) => {
		const { paired } = await fixture(onTestFinished);
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await trees.hello();
		for (let i = 0; i < 17; i++) {
			trees.send({ type: "query", query: "worktrees", queryId: String(i), params: { bad: true } });
		}
		const remove = { intentId: "remove" };
		expect(await trees.intent("remove_worktree", {}, remove)).toMatchObject({ reason: { code: "invalid_input" } });
		expect(await trees.intent("remove_worktree", { worktreeId: "missing" }, remove)).toMatchObject({
			reason: { code: "failed", message: "worktree_not_found" },
		});
		const errors = trees.frames.filter((frame) => frame.type === "query_error");
		expect(errors.slice(0, 16).map((frame) => frame.reason.code)).toEqual(Array(16).fill("invalid_input"));
		expect(errors[16]?.reason.code).toBe("unavailable");
		expect(errors[16]?.reason.retryAfterMs).toBeGreaterThan(0);
		expect(errors[16]?.reason.retryAfterMs).toBeLessThanOrEqual(2000);
	}, 30_000);

	it("distinguishes the relay caller from the manager forcing removal", async ({ onTestFinished }) => {
		const { harness, paired, caller, audit } = await fixture(onTestFinished);
		repository(harness.workspacePath);
		const { sessionId } = await harness.createSession();
		const phone = (await paired.openConversation({ target: "session", sessionId })).phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		const worktreeId = "feature";
		expect(await phone.intent("create_worktree", { worktreeName: worktreeId })).toMatchObject({ type: "accepted" });
		const session = randomUUID();
		const checkout = (await paired.openConversation({ target: "new", sessionId: session, worktreeId })).phone!;
		await checkout.hello();
		await checkout.subscribe(session);
		const manager = await pairPhone(harness);
		onTestFinished(() => manager.close());
		const trees = (await manager.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await trees.hello();
		expect(await trees.intent("remove_worktree", { worktreeId, force: true })).toMatchObject({
			type: "accepted",
			result: { worktreeId, removed: true, stoppedRuntimeCount: 1, closedStreamCount: 1 },
		});
		await checkout.ended;
		expect(await phone.intent("unregister_workspace", { workspaceName: harness.workspaceName })).toMatchObject({
			type: "accepted",
		});
		await Promise.all([phone.ended, trees.ended]);
		expect(audit()).toEqual([
			{
				...caller,
				type: "worktree_created",
				success: true,
				details: { source: "remote_rpc", worktreeId, branch: "volt/feature" },
			},
			{
				...caller,
				clientNodeId: manager.nodeId,
				type: "worktree_removed",
				success: true,
				details: { source: "remote_workspace_management_stream", worktreeId, force: true, stoppedRuntimeCount: 1 },
			},
			{
				...caller,
				type: "workspace_unregistered",
				success: true,
				details: { source: "remote_rpc", closedStreamCount: 1, stoppedRuntimeCount: 1 },
			},
		]);
	}, 90_000);

	it("reports log validation errors without content, rejected names or host paths", async ({ onTestFinished }) => {
		const { harness, paired, caller, audit } = await fixture(onTestFinished);
		const { sessionId } = await harness.createSession();
		const phone = (await paired.openConversation({ target: "session", sessionId })).phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		const content = "private-fixture-\u00e9\n";
		const uploaded = { path: ".volt/device-logs/phone.log", byteCount: Buffer.byteLength(content) };
		expect(await phone.intent("upload_device_logs", { fileName: "phone.log", content })).toMatchObject({
			type: "accepted",
			result: uploaded,
		});
		expect(readFileSync(join(harness.workspacePath, uploaded.path), "utf8")).toBe(content);
		const invalid = '"fileName" must contain only letters, digits, ".", "_", or "-" and must not start with "."';
		const empty = '"content" must be a non-empty string';
		const blocked = join(harness.workspacePath, ".volt", "device-logs", "blocked.log");
		mkdirSync(blocked);
		for (const [input, message] of [
			[{ fileName: ".private-filename", content }, invalid],
			[{ content: "" }, empty],
			[{ fileName: "blocked.log", content }, "device_log_write_failed"],
		] as const) {
			expect(await phone.intent("upload_device_logs", input)).toMatchObject({
				type: "rejected",
				reason: { code: "failed", message },
			});
		}
		expect(existsSync(join(harness.workspacePath, ".volt", "device-logs", ".private-filename"))).toBe(false);
		const event = { ...caller, type: "device_log_uploaded" };
		expect(audit()).toEqual([
			{ ...event, success: true, details: uploaded },
			{ ...event, success: false, error: invalid },
			{ ...event, success: false, error: empty },
			{ ...event, success: false, error: "device_log_write_failed" },
		]);
		const { logPath } = getDaemonPaths(harness.agentDir);
		expect(JSON.stringify([phone.frames, audit(), readFileSync(logPath, "utf8")])).not.toMatch(
			/private-fixture|private-filename|blocked\.log|volt-daemon-harness-/,
		);
	}, 60_000);

	it("preserves failed and successful outcomes when audit is unavailable", async ({ onTestFinished }) => {
		const { harness, paired } = await fixture(onTestFinished);
		const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		const registration = (await paired.openWorkspace("workspaceManagement", "unregister_workspace")).phone!;
		await trees.hello();
		await registration.hello();
		const { agentDir, workspaceName } = harness;
		const { auditPath } = getDaemonPaths(agentDir);
		renameSync(auditPath, `${auditPath}.saved`);
		mkdirSync(auditPath);
		expect(await trees.intent("remove_worktree", { worktreeId: "missing" })).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "worktree_not_found" },
		});
		expect(await registration.intent("unregister_workspace", { workspaceName })).toMatchObject({ type: "accepted" });
		expect((await harness.status()).workspaces).toEqual([]);
	}, 45_000);
});
