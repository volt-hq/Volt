/**
 * `volt daemon print-env`: what voltd's login shell runs from a standalone binary to report its environment.
 * It has no imports, so `cli.ts` answers it without loading the app.
 */

/**
 * Write this process's environment, without the marker, between two copies of the marker that
 * `VOLT_ENV_MARKER` names; without a marker, fail, since only voltd's environment resolution runs it.
 */
export function runDaemonPrintEnv(): void {
	const { VOLT_ENV_MARKER: marker, ...printed } = process.env;
	if (!marker) {
		console.error("Error: volt daemon print-env is internal to voltd's environment resolution");
		process.exitCode = 1;
		return;
	}
	process.stdout.write(marker + JSON.stringify(printed) + marker);
}
