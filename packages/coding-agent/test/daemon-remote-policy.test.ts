import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDaemonClient, type DaemonClient } from "../src/daemon/control-client.ts";
import { runVoltDaemon, type VoltdRuntimeServices } from "../src/daemon/main.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { type DaemonProbeResult, probeDaemon } from "../src/daemon/spawn.ts";
import { createEmptyVoltdState } from "../src/daemon/state.ts";

describe("voltd remote tool policy settings", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "voltd-remote-policy-"));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	async function waitForHealthy(): Promise<DaemonProbeResult> {
		let status = await probeDaemon(agentDir);
		for (let attempt = 0; !status.healthy && attempt < 50; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			status = await probeDaemon(agentDir);
		}
		expect(status.healthy).toBe(true);
		return status;
	}

	function connect(probe: DaemonProbeResult): DaemonClient {
		return createDaemonClient({
			socketPath: probe.socketPath,
			client: "cli",
			version: "test",
			authToken: probe.authToken,
			reconnect: false,
		});
	}

	/** Write the state file the next daemon starts from: an empty state with `sections` in it. */
	function seedState(sections: object): void {
		const { statePath } = getDaemonPaths(agentDir);
		mkdirSync(dirname(statePath), { recursive: true });
		writeFileSync(statePath, JSON.stringify({ ...createEmptyVoltdState(), ...sections }));
	}

	it(
		"reports its remote tool policy, also while another process holds the settings lock",
		{
			timeout: 30_000,
		},
		async () => {
			const settings = { remote: { denyTools: ["bash"] }, profiles: { away: { remote: { allowTools: ["read"] } } } };
			writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
			mkdirSync(join(agentDir, "settings.json.lock"));
			const daemon = runVoltDaemon({ agentDir, foreground: false });
			const client = connect(await waitForHealthy());

			const status = await client.request({ type: "status" });
			expect(status).toMatchObject({
				type: "status_result",
				remotePolicy: { denyTools: ["bash"], toolsBlockedBy: ["profiles.away.remote.allowTools"] },
			});

			await client.request({ type: "shutdown" });
			await client.close();
			await expect(daemon).resolves.toBe(0);
		},
	);

	/**
	 * The remote tool policy a daemon with `settings` holds once it serves, the workspaces its status lists, and its
	 * state file read then: shutting down writes the file again. The daemon has shut down cleanly when this resolves.
	 */
	async function serve(settings: object) {
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
		let services: VoltdRuntimeServices | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			(runtime) => {
				services = runtime;
				return {};
			},
		]);
		const client = connect(await waitForHealthy());
		const state = readFileSync(getDaemonPaths(agentDir).statePath, "utf8");
		const status = await client.request({ type: "status" });
		if (status.type !== "status_result") throw new Error(`Unexpected ${status.type}`);
		await client.close();
		services?.requestShutdown("cli");
		await expect(daemon).resolves.toBe(0);
		return { policy: services?.remoteToolPolicy, workspaces: status.workspaces, state };
	}

	it.each([
		{ title: "a string", denyTools: "bash" },
		{ title: "a list with a number", denyTools: ["bash", 1] },
		{ title: "an object", denyTools: {} },
		{ title: "null", denyTools: null },
	])("refuses to start when remote.denyTools is $title", { timeout: 30_000 }, async ({ denyTools }) => {
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ remote: { denyTools } }, null, 2)}\n`);
		await expect(runVoltDaemon({ agentDir, foreground: false })).resolves.toBe(1);
		expect(readFileSync(getDaemonPaths(agentDir).logPath, "utf8")).toContain(
			"invalid remote.denyTools setting: expected an array of tool names",
		);
	});

	it("refuses to start with settings that hold no object", { timeout: 30_000 }, async () => {
		writeFileSync(join(agentDir, "settings.json"), "[]");
		await expect(runVoltDaemon({ agentDir, foreground: false })).resolves.toBe(1);
		expect(readFileSync(getDaemonPaths(agentDir).logPath, "utf8")).toContain("failed to load global settings");
	});

	it(
		"starts with a warning about an inactive profile's prompts, and keeps its tool policy",
		{
			timeout: 30_000,
		},
		async () => {
			const { policy } = await serve({ remote: { denyTools: ["bash"] }, profiles: { inactive: { prompts: "" } } });
			expect(policy).toEqual({ denyTools: ["bash"], toolsBlockedBy: [] });
			expect(readFileSync(getDaemonPaths(agentDir).logPath, "utf8")).toContain(
				'warn daemon global settings: "profiles.inactive.prompts"',
			);
		},
	);

	it.each([{ relay: "canary" }, { relay: "" }, { relay: null }, { relay: true }, { relay: {} }])(
		"refuses to start when remote.relay is $relay",
		{ timeout: 30_000 },
		async (remote) => {
			writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ remote }, null, 2)}\n`);
			await expect(runVoltDaemon({ agentDir, foreground: false })).resolves.toBe(1);
			expect(readFileSync(getDaemonPaths(agentDir).logPath, "utf8")).toContain(
				'invalid remote.relay setting: expected "production" or "testflight"',
			);
		},
	);

	it.each([
		{ title: "denies nothing without remote.denyTools", settings: {}, denied: [] },
		{ title: "denies nothing for an empty remote.denyTools", settings: { remote: { denyTools: [] } }, denied: [] },
		{
			title: "trims the names of remote.denyTools and drops empties and duplicates",
			settings: { remote: { denyTools: [" bash ", "", "bash", "deploy"] } },
			denied: ["bash", "deploy"],
		},
		{
			title: "ignores the remote.denyTools of the active profile",
			settings: { defaultProfile: "away", profiles: { away: { remote: { denyTools: ["bash"] } } } },
			denied: [],
		},
		{
			title: "ignores the remote.denyTools of an inactive profile",
			settings: { profiles: { away: { remote: { denyTools: ["bash"] } } } },
			denied: [],
		},
		{
			title: "keeps the global remote.denyTools under an active profile that empties it",
			settings: {
				remote: { denyTools: ["bash"] },
				defaultProfile: "away",
				profiles: { away: { remote: { denyTools: [] } } },
			},
			denied: ["bash"],
		},
	])("$title", { timeout: 30_000 }, async ({ settings, denied }) => {
		expect((await serve(settings)).policy).toEqual({ denyTools: denied, toolsBlockedBy: [] });
	});

	it("keeps remote.denyTools out of the daemon state", { timeout: 30_000 }, async () => {
		const { policy, state } = await serve({ remote: { denyTools: ["deploy_site"] } });
		expect(policy?.denyTools).toEqual(["deploy_site"]);
		expect(state).toContain("detachedRuntimeTtlMs");
		expect(state).not.toContain("denyTools");
		expect(state).not.toContain("deploy_site");
	});

	it.each([
		{ title: "a list", settings: { remote: { allowTools: ["read"] } }, blockedBy: ["remote.allowTools"] },
		{ title: "an empty list", settings: { remote: { allowTools: [] } }, blockedBy: ["remote.allowTools"] },
		{ title: "null", settings: { remote: { allowTools: null } }, blockedBy: ["remote.allowTools"] },
		{ title: "a string", settings: { remote: { allowTools: "read" } }, blockedBy: ["remote.allowTools"] },
		{ title: "an object", settings: { remote: { allowTools: {} } }, blockedBy: ["remote.allowTools"] },
		{
			title: "null in the active profile",
			settings: { defaultProfile: "away", profiles: { away: { remote: { allowTools: null } } } },
			blockedBy: ["profiles.away.remote.allowTools"],
		},
		{
			title: "a list in an inactive profile",
			settings: { profiles: { away: { remote: { allowTools: ["read"] } } } },
			blockedBy: ["profiles.away.remote.allowTools"],
		},
		{
			title: "one in the base settings and one in a profile",
			settings: {
				remote: { allowTools: ["read"] },
				profiles: { home: { remote: { denyTools: [] } }, away: { remote: { allowTools: [] } } },
			},
			blockedBy: ["remote.allowTools", "profiles.away.remote.allowTools"],
		},
		{
			title: "nothing without the setting",
			settings: { remote: { lanDiscovery: false }, profiles: { home: { remote: { denyTools: [] } } } },
			blockedBy: [],
		},
	])(
		"blocks phone tools and warns for a leftover remote.allowTools: $title",
		{ timeout: 30_000 },
		async ({ settings, blockedBy }) => {
			expect((await serve(settings)).policy).toEqual({ denyTools: [], toolsBlockedBy: blockedBy });
			const warnings = readFileSync(getDaemonPaths(agentDir).logPath, "utf8")
				.split("\n")
				.filter((line) => line.includes("remote.allowTools"));
			expect(warnings).toHaveLength(blockedBy.length);
			for (const [index, path] of blockedBy.entries()) {
				expect(warnings[index]).toContain(` warn daemon \`${path}\` is no longer supported`);
				expect(warnings[index]).toContain("`remote.denyTools`");
				expect(warnings[index]).toContain("`volt daemon restart`");
			}
		},
	);

	it("rewrites a state file that still holds an old tool list without it", { timeout: 30_000 }, async () => {
		seedState({
			settings: { ...createEmptyVoltdState().settings, detachedRuntimeTtlMs: 60_000, allowTools: ["read"] },
		});
		const { policy, state } = await serve({});
		expect(policy).toEqual({ denyTools: [], toolsBlockedBy: [] });
		expect(JSON.parse(state).settings).toEqual({ detachedRuntimeTtlMs: 60_000 });
	});

	it("blocks a workspace stored with a tool list at every start, and names it", { timeout: 30_000 }, async () => {
		const listed = { name: "listed", path: join(agentDir, "listed") };
		const plain = { name: "plain", path: join(agentDir, "plain") };
		const workspaceGenerations = [
			{ workspaceName: "listed", generation: 1 },
			{ workspaceName: "plain", generation: 2 },
		];
		seedState({
			workspaceGenerationCounter: 2,
			workspaceGenerations,
			workspaces: [{ ...listed, allowedTools: "read" }, plain],
		});
		const blocked = [{ ...listed, toolsBlocked: true }, plain];

		for (const starts of [1, 2]) {
			const { workspaces, state } = await serve({});
			expect(JSON.parse(state)).toMatchObject({ workspaceGenerationCounter: 2, workspaceGenerations });
			expect(JSON.parse(state).workspaces).toStrictEqual(blocked);
			expect(workspaces).toStrictEqual(blocked);

			const log = readFileSync(getDaemonPaths(agentDir).logPath, "utf8").split("\n");
			const warnings = log.filter((line) => line.includes("still had a tool list of its own"));
			expect(warnings).toHaveLength(starts);
			for (const warning of warnings) {
				expect(warning).toContain(" warn daemon Workspace `listed` ");
				expect(warning).toContain("`remote.denyTools`");
				expect(warning).toContain("`volt remote workspace remove`");
				expect(warning).toContain("`volt remote workspace add`");
			}
		}
	});
});
