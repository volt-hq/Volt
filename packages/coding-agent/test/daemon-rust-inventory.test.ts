import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import {
	createDaemonHarness,
	type DaemonClientHarness,
	daemonImplementations,
	type RestartableDaemonHarness,
} from "./suite/daemon-harness.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";

async function gateProbes(harness: RestartableDaemonHarness): Promise<string> {
	// The two scheduling tests need a barrier, not the full extension SDK startup.
	const release = join(harness.agentDir, "release");
	writeFileSync(join(harness.agentDir, "settings.json"), "{}");
	harness.workerEnv.VOLT_TEST_INVENTORY_RELEASE = release;
	harness.workerEnv.NODE_OPTIONS = `--import=${new URL("./fixtures/daemon-inventory-preload.mjs", import.meta.url).href}`;
	await harness.restart("clean");
	return release;
}

function projectExtension(root: string): string {
	const folder = join(root, ".volt", "extensions");
	mkdirSync(folder, { recursive: true });
	const marker = join(root, "loaded");
	writeFileSync(
		join(folder, "engines.ts"),
		`import { appendFileSync } from "node:fs";
export const manifest = { id: "engines", displayName: "Engines" };
appendFileSync(${JSON.stringify(marker)}, "1");
export default function (volt) {
	console.log("extension stdout");
	volt.registerReviewEngine("phone", {
		label: "Phone", description: ${JSON.stringify(`Checks ${root}`)}, targets: ["pr"], remoteSafe: true,
		parameters: {
			type: "object", properties: { depth: { type: "integer" }, privateOption: { type: "boolean" } },
			required: ["depth", "privateOption"],
		},
		localOnly: ["privateOption"], async run() {},
	});
	volt.registerReviewEngine("desk", {
		label: "Desk", description: "Local only", targets: ["pr"], remoteSafe: false, async run() {},
	});
}
`,
	);
	return marker;
}

function initRepo(harness: DaemonClientHarness): void {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: harness.workspacePath, env: harness.workerEnv, windowsHide: true });
	git("init", "-q", "--template=", "--initial-branch=main");
	git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base");
}

async function checkout(harness: DaemonClientHarness, worktreeName: string) {
	const created = await harness.control.request({
		type: "worktree_create",
		workspaceName: harness.workspaceName,
		worktreeName,
	});
	if (created.type !== "worktree_result") throw new Error(`Checkout failed: ${JSON.stringify(created)}`);
	return created.worktree;
}

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust Iroh inventories", () => {
	it("reads the authenticated catalog and trusted defaults without loading extensions", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
		onTestFinished(() => harness.dispose());
		const { agentDir, workspaceName, workspacePath } = harness;
		const marker = projectExtension(workspacePath);
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const stream = await paired.openWorkspace("workspaceDiscovery", "agent_options");
		expect(stream.handshake).toMatchObject({ success: true, workspaceDiscovery: { purpose: "agent_options" } });
		const phone = stream.phone!;
		await phone.hello();
		for (const params of [null, [], { workspaceName: "other" }, { worktreeId: "topic" }]) {
			expect(await phone.query("agent_options", params)).toMatchObject({
				type: "query_error",
				reason: { code: "invalid_input" },
			});
		}
		expect(await phone.query("extension_inventory")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		// The harness's faux provider is an extension, not part of the configured catalog.
		expect(await phone.query("agent_options")).toMatchObject({
			type: "query_error",
			reason: { code: "failed", message: "No authenticated models are available for agent configuration" },
		});
		const settings = JSON.stringify({ defaultProvider: "fixture", defaultModel: "plain", defaultFastMode: true });
		writeFileSync(join(agentDir, "settings.json"), settings);
		writeFileSync(
			join(workspacePath, ".volt", "settings.json"),
			JSON.stringify({ defaultModel: "deep", defaultThinkingLevel: "high" }),
		);
		const cost = { input: 0.125, output: 1, cacheRead: 0, cacheWrite: 0 };
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fixture: {
						api: "openai-completions",
						baseUrl: "https://fixture.invalid/v1",
						apiKey: "fixture-key",
						headers: { Authorization: "private-header" },
						models: [
							{ id: "plain", name: `Local ${workspacePath}` },
							{ id: "deep", reasoning: true, cost: { ...cost, tiers: [{ inputTokensAbove: 100, input: 1 }] } },
						],
					},
				},
			}),
		);
		const catalog = await phone.query("agent_options", {});
		expect(catalog).toMatchObject({
			type: "result",
			data: {
				workspaceName,
				models: [
					{ id: "deep", provider: "fixture", cost },
					{ id: "plain", name: "Local /workspace", availableThinkingLevels: ["off"], supportsFastMode: false },
				],
				defaultConfig: {
					model: { provider: "fixture", modelId: "plain" },
					thinkingLevel: "off",
					fastModeEnabled: false,
					agentMode: "build",
				},
			},
		});
		expect(JSON.stringify(catalog)).not.toMatch(/fixture-key|private-header|tiers/);
		new ProjectTrustStore(agentDir).set(workspacePath, true);
		expect(await phone.query("agent_options")).toMatchObject({
			type: "result",
			data: { defaultConfig: { model: { provider: "fixture", modelId: "deep" }, thinkingLevel: "high" } },
		});
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(settings);
		expect(existsSync(marker)).toBe(false);
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);

	it("gates project factories on saved trust and returns only the remote view", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
		onTestFinished(() => harness.dispose());
		const { agentDir, workspaceName, workspacePath } = harness;
		const marker = projectExtension(workspacePath);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		expect(
			await harness.control.request({
				type: "client_access_update",
				clientNodeId: paired.nodeId,
				expectedRevision: 1,
				allowedTools: [],
				rpcCapabilities: ["conversation.observe.v1"],
			}),
		).toMatchObject({ type: "client_access_updated" });
		expect((await paired.openWorkspace("workspaceDiscovery", "agent_options")).handshake).toMatchObject({
			success: false,
			error: "rpc_capability_denied: model.select.v1",
		});
		const phone = (await paired.openWorkspace("workspaceDiscovery", "extensions")).phone!;
		await phone.hello();
		expect(await phone.query("agent_options")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		for (const params of [
			{ root: workspacePath },
			{ projectTrusted: true },
			{ profile: "other" },
			{ worktreeId: null },
			{ worktreeId: "../escape" },
		]) {
			expect(await phone.query("extension_inventory", params)).toMatchObject({
				type: "query_error",
				reason: { code: "invalid_input" },
			});
		}
		const untrusted = await phone.query("extension_inventory");
		expect(untrusted).toMatchObject({ type: "result" });
		expect(untrusted).toHaveProperty("data", {
			workspaceName,
			projectTrusted: false,
			extensions: [],
			reviewEngines: [],
		});
		expect(existsSync(marker)).toBe(false);
		const trust = new ProjectTrustStore(agentDir);
		trust.set(workspacePath, true);
		const peer = (await paired.openWorkspace("workspaceDiscovery", "extensions")).phone!;
		await peer.hello();
		const [trusted, concurrent] = await Promise.all([
			phone.query("extension_inventory"),
			peer.query("extension_inventory"),
		]);
		expect(concurrent).toEqual({ ...trusted, queryId: concurrent.queryId });
		expect(concurrent.queryId).not.toBe(trusted.queryId);
		expect(trusted).toMatchObject({
			type: "result",
			data: {
				workspaceName,
				projectTrusted: true,
				standardReviewParameters: { properties: { streamlined: { default: false } } },
				extensions: [{ id: "engines", scope: "project", state: "active" }],
				reviewEngines: [
					{
						id: "ext:engines/phone",
						description: "Checks /workspace",
						parameters: { properties: { depth: { type: "integer" } }, required: ["depth"] },
					},
				],
			},
		});
		expect(JSON.stringify(trusted)).not.toMatch(/fingerprint|localOnly|privateOption|desk|extension stdout/);
		expect(await phone.query("extension_inventory")).toMatchObject({
			type: "result",
			data: { projectTrusted: true },
		});
		expect(readFileSync(marker, "utf8")).toBe("1");
		trust.set(workspacePath, false);
		expect(await peer.query("extension_inventory")).toMatchObject({
			type: "result",
			data: { projectTrusted: false, extensions: [], reviewEngines: [] },
		});
		expect(readFileSync(marker, "utf8")).toBe("1");
		expect((await harness.status()).workers).toHaveLength(0);
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
			type: "ok",
		});
		await phone.ended;
	}, 60_000);

	it("queues a third root behind two running probes and shares a waiting root", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true, restartable: true });
		onTestFinished(() => harness.dispose());
		const { agentDir, workspacePath } = harness;
		const release = await gateProbes(harness);
		initRepo(harness);
		const topic = await checkout(harness, "topic");
		const other = await checkout(harness, "other");
		new ProjectTrustStore(agentDir).set(workspacePath, true);
		const markers = [workspacePath, topic.path, other.path].map((root) => join(root, "started"));
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const open = async () => {
			const phone = (await paired.openWorkspace("workspaceDiscovery", "extensions")).phone!;
			await phone.hello();
			return phone;
		};
		const one = await open();
		const two = await open();
		const three = await open();
		const four = await open();
		const leaving = await pairPhone(harness, { label: "leaving" });
		onTestFinished(() => leaving.close());
		const revoked = (await leaving.openWorkspace("workspaceDiscovery", "extensions")).phone!;
		await revoked.hello();
		const results = Promise.all([
			one.query("extension_inventory"),
			two.query("extension_inventory", { worktreeId: topic.id }),
			three.query("extension_inventory", { worktreeId: other.id }),
			four.query("extension_inventory", { worktreeId: other.id }),
		]);
		revoked.send({ type: "query", query: "extension_inventory", queryId: "revoked" });
		let responses: Awaited<typeof results>;
		try {
			await expect.poll(() => markers.filter((path) => existsSync(path))).toHaveLength(2);
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: leaving.nodeId })).toMatchObject({
				type: "ok",
			});
			await revoked.ended;
		} finally {
			writeFileSync(release, "go");
			responses = await results;
		}
		expect(revoked.frames.some((frame) => frame.type === "result" || frame.type === "query_error")).toBe(false);
		expect(responses).toMatchObject([
			{ type: "result", data: { projectTrusted: true } },
			{ type: "result", data: { worktreeId: topic.id } },
			{ type: "result", data: { worktreeId: other.id } },
			{ type: "result", data: { worktreeId: other.id } },
		]);
		expect(markers.map((path) => readFileSync(path, "utf8"))).toEqual(["1", "1", "1"]);
	}, 60_000);

	it("does not deliver or keep a trusted probe after trust changes mid-flight", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true, restartable: true });
		onTestFinished(() => harness.dispose());
		const { agentDir, workspacePath } = harness;
		const release = await gateProbes(harness);
		const trust = new ProjectTrustStore(agentDir);
		trust.set(workspacePath, true);
		const marker = join(workspacePath, "started");
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const phone = (await paired.openWorkspace("workspaceDiscovery", "extensions")).phone!;
		await phone.hello();
		const pending = phone.query("extension_inventory");
		let response: Awaited<typeof pending>;
		try {
			await expect.poll(() => existsSync(marker)).toBe(true);
			trust.set(workspacePath, false);
		} finally {
			writeFileSync(release, "go");
			response = await pending;
		}
		expect(response).toMatchObject({
			type: "query_error",
			reason: { code: "failed", message: "extension_inventory_failed" },
		});
		trust.set(workspacePath, true);
		expect(await phone.query("extension_inventory")).toMatchObject({
			type: "result",
			data: { projectTrusted: true },
		});
		expect(readFileSync(marker, "utf8")).toBe("11");
	}, 60_000);

	it("selects a managed checkout by ID, never falling back to the workspace", async ({ onTestFinished }) => {
		const harness = await createDaemonHarness({
			implementation: "rust",
			loopbackIroh: true,
			remote: { pullRequestDiscovery: false },
		});
		onTestFinished(() => harness.dispose());
		const { workspaceName, workspacePath, agentDir } = harness;
		initRepo(harness);
		const { id, path } = await checkout(harness, "topic");
		const marker = projectExtension(path);
		new ProjectTrustStore(agentDir).set(workspacePath, true);
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const phone = (await paired.openWorkspace("workspaceDiscovery", "extensions")).phone!;
		await phone.hello();
		const inventory = await phone.query("extension_inventory", { worktreeId: id });
		expect(inventory).toMatchObject({
			type: "result",
			data: {
				workspaceName,
				worktreeId: id,
				projectTrusted: true,
				reviewEngines: [{ id: "ext:engines/phone", description: expect.stringMatching(/^Checks \/workspace/) }],
			},
		});
		expect(JSON.stringify(inventory)).not.toContain(JSON.stringify(agentDir).slice(1, -1));
		expect(existsSync(marker)).toBe(true);
		renameSync(path, `${path}-missing`);
		for (const worktreeId of [id, "other"]) {
			expect(await phone.query("extension_inventory", { worktreeId })).toMatchObject({
				type: "query_error",
				reason: { code: "failed", message: "worktree_not_found" },
			});
		}
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);
});
