/** Process boundary for restart tests. Unlike `daemon run`, do not start the Iroh service. */
import { basename, dirname } from "node:path";
import { runVoltDaemon } from "../../src/daemon/main.ts";
import { ProcessWorkerLauncher } from "../../src/daemon/worker-launcher.ts";

const agentDir = process.env.VOLT_CODING_AGENT_DIR;
if (!agentDir || agentDir !== process.cwd() || !basename(dirname(agentDir)).startsWith("volt-daemon-harness-")) {
	throw new Error("Expected a private daemon harness profile");
}
process.exit(await runVoltDaemon({ agentDir, foreground: false, workerLauncher: new ProcessWorkerLauncher() }));
