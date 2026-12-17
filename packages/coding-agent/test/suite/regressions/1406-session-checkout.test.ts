import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { expect, it } from "vitest";
import type { ControlRequest } from "../../../src/daemon/control-protocol.ts";
import { observeSessionCheckout } from "../../../src/daemon/worker/hosted.ts";
import { createHarness } from "../harness.ts";

it("#1406: a worker invalidates the old checkout on enter and exit without a phone subscription", async ({
	onTestFinished,
}) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-1406-")));
	onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
	const cwd = join(root, "repo");
	const path = join(root, "output-guard");
	mkdirSync(cwd);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
	execFileSync(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@volt.invalid", "commit", "-q", "--allow-empty", "-m", "init"],
		{ cwd },
	);
	execFileSync("git", ["worktree", "add", "-q", "-b", "feature/guard", path], { cwd });
	const harness = await createHarness({ cwd });
	onTestFinished(harness.cleanup);
	const reports: Extract<ControlRequest, { type: "change_observe" }>["gitContext"][] = [];
	onTestFinished(observeSessionCheckout(harness.session, (checkout) => reports.push(checkout)));
	const latest = () => reports.at(-1);
	await expect.poll(latest, { timeout: 5000 }).toMatchObject({ branch: "main" });
	const home = latest();
	expect(home).not.toHaveProperty("worktree");
	for (const action of ["enter", "exit"]) {
		reports.length = 0;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action, ...(action === "enter" ? { path } : {}) }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt(action);
		const expected =
			action === "enter" ? { ...home, branch: "feature/guard", worktree: { name: "output-guard" } } : home;
		await expect.poll(latest, { timeout: 5000 }).toEqual(expected);
		expect(reports.indexOf(null)).toBeGreaterThanOrEqual(0);
		expect(reports.indexOf(null)).toBeLessThan(reports.findIndex((entry) => entry?.branch === expected?.branch));
	}
}, 20_000);
