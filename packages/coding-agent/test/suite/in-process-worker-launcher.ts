/**
 * Conversation workers in the test's own process, connected over the
 * daemon's real control socket with role `worker`, so the daemon harness and
 * its tests steer and observe workers without spawning processes. The daemon
 * runs `ProcessWorkerLauncher`; `test/daemon-worker-process.test.ts` covers
 * workers as processes.
 */

import { KeepAwakeController } from "../../src/daemon/keep-awake.ts";
import type { RunWorkerOptions } from "../../src/daemon/worker/host.ts";
import { runWorker } from "../../src/daemon/worker/host.ts";
import type {
	LaunchedWorker,
	WorkerExit,
	WorkerLauncher,
	WorkerLaunchRequest,
} from "../../src/daemon/worker-launcher.ts";

/** A keep-awake controller that starts no process: it does not know the platform. */
export const inertKeepAwake = (): KeepAwakeController => new KeepAwakeController({ platform: "aix" });

type InProcessWorkerOptions = Pick<RunWorkerOptions, "lockRetryMs" | "createKeepAwake" | "signal" | "onStopping">;

export class InProcessWorkerLauncher implements WorkerLauncher {
	private readonly options: InProcessWorkerOptions;

	/**
	 * `lockRetryMs`: how long a worker's primary open retries a held lock (75 s by default). `createKeepAwake`: what
	 * keeps the computer awake for a goal; nothing does by default. `signal`: asks every worker launched here to exit,
	 * later ones included, as a signal asks a worker process. `onStopping`: a worker began to stop.
	 */
	constructor(options: InProcessWorkerOptions = {}) {
		this.options = { createKeepAwake: inertKeepAwake, ...options };
	}

	launch(request: WorkerLaunchRequest): LaunchedWorker {
		const exited = runWorker(request, this.options).then(
			(run) => run.exit,
			(error: unknown): WorkerExit => ({
				reason: "crashed",
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return {
			pid: process.pid,
			exited,
			// A worker in this process cannot be killed; its forced stop already aborted its turn.
			kill: () => {},
		};
	}
}
