import { createIrohDaemonService } from "./iroh-service.ts";
import { resolveDaemonEnvironment } from "./login-environment.ts";
import { DAEMON_IDLE_EXIT_MS, runVoltDaemon } from "./main.ts";
import { restrictWindowsPipeAccess } from "./windows-pipe-access.ts";
import { ProcessWorkerLauncher } from "./worker-launcher.ts";

export function runForegroundDaemon(agentDir: string, serviceStart: boolean): Promise<number> {
	return runVoltDaemon(
		{
			agentDir,
			foreground: true,
			prepareEnvironment: () => resolveDaemonEnvironment({ serviceStart }),
			...(process.platform === "win32" ? { restrictPipeAccess: restrictWindowsPipeAccess } : {}),
			workerLauncher: new ProcessWorkerLauncher(),
			// The login service keeps its daemon. An on-demand daemon exits once nothing needs it (D8).
			...(serviceStart ? {} : { idleExitMs: DAEMON_IDLE_EXIT_MS }),
		},
		[createIrohDaemonService()],
	);
}
