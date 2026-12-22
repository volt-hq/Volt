import { isatty } from "node:tty";

/** Check the original streams before starting either the adapter or the CLI. */
export function npmTerminalEnabled(): boolean {
	return (
		process.env.VOLT_SHARED_UI !== "0" &&
		!process.env.VOLT_STARTUP_BENCHMARK &&
		!process.env.NODE_OPTIONS &&
		process.execArgv.length === 0 &&
		isatty(0) &&
		isatty(1)
	);
}
