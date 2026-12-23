import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDaemonClient } from "../src/daemon/control-client.ts";
import { runVoltDaemon, type VoltdRuntimeServices } from "../src/daemon/main.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { type DaemonProbeResult, probeDaemon } from "../src/daemon/spawn.ts";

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

	it.each([
		{ title: "syncs remote.allowTools into daemon state without collapsing deny-all", allowTools: [], locked: false },
		{
			title: "starts with remote.allowTools while another process holds the settings lock",
			allowTools: ["read"],
			locked: true,
		},
	])("$title", { timeout: 30_000 }, async ({ allowTools, locked }) => {
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ remote: { allowTools } }, null, 2)}\n`);
		if (locked) mkdirSync(join(agentDir, "settings.json.lock"));
		const daemon = runVoltDaemon({ agentDir, foreground: false });
		const probe = await waitForHealthy();
		const client = createDaemonClient({
			socketPath: probe.socketPath,
			client: "cli",
			version: "test",
			authToken: probe.authToken,
			reconnect: false,
		});

		const status = await client.request({ type: "status" });
		expect(status).toMatchObject({
			type: "status_result",
			remotePolicy: { allowTools },
		});

		await client.request({ type: "shutdown" });
		await client.close();
		await expect(daemon).resolves.toBe(0);

		const persisted = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
			settings?: { allowTools?: string[] | null };
		};
		expect(persisted.settings?.allowTools).toEqual(allowTools);
	});

	/** The denied names a daemon with `settings` holds once it serves; it has shut down cleanly when this resolves. */
	async function servedDenyTools(settings: object): Promise<readonly string[] | undefined> {
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
		let services: VoltdRuntimeServices | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			(runtime) => {
				services = runtime;
				return {};
			},
		]);
		await waitForHealthy();
		services?.requestShutdown("cli");
		await expect(daemon).resolves.toBe(0);
		return services?.remoteToolPolicy.denyTools;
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
		expect(await servedDenyTools(settings)).toEqual(denied);
	});

	it("keeps remote.denyTools out of the daemon state", { timeout: 30_000 }, async () => {
		expect(await servedDenyTools({ remote: { denyTools: ["deploy_site"] } })).toEqual(["deploy_site"]);
		const persisted = readFileSync(getDaemonPaths(agentDir).statePath, "utf8");
		expect(persisted).toContain("allowTools");
		expect(persisted).not.toContain("denyTools");
		expect(persisted).not.toContain("deploy_site");
	});
});
