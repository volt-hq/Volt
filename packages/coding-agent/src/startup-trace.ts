/**
 * EXPERIMENT (PR #1174 CI diagnostics, not for merge): timestamped startup phases on stderr when
 * VOLT_STARTUP_TRACE is set. Times are milliseconds since process start.
 */
import { performance } from "node:perf_hooks";

export function startupTrace(phase: string): void {
	if (!process.env.VOLT_STARTUP_TRACE) return;
	process.stderr.write(`[startup-trace +${performance.now().toFixed(0)}ms pid=${process.pid}] ${phase}\n`);
}
