import { vi } from "vitest";
import * as daemonSpawn from "../../src/daemon/spawn.ts";
import { testBundlePath } from "../cli-process.ts";

/** Point ProcessWorkerLauncher at this run's CLI. Leave spawning, worker arguments and environment to the launcher. */
export function useBundledDaemonCli(): () => void {
	const invocation = daemonSpawn.resolveDaemonCliInvocation();
	const resolver = vi.spyOn(daemonSpawn, "resolveDaemonCliInvocation").mockReturnValue({
		...invocation,
		entryArgs: [testBundlePath("cli.js")],
	});
	return () => resolver.mockRestore();
}
