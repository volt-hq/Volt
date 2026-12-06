/**
 * The CLI's app startup, loaded by `cli.ts` for every command other than `--version`.
 */
import { handleLspAuditCommand } from "./cli/lsp-audit.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";
import { startupTrace } from "./startup-trace.ts";

startupTrace("cli-main.ts evaluated");

export async function runCli(args: string[]): Promise<void> {
	startupTrace("runCli start");
	if (await handleLspAuditCommand(args)) {
		startupTrace("runCli lsp audit handled");
		return;
	}
	// Configure undici only for normal startup, never for an offline audit.
	configureHttpDispatcher();
	startupTrace("runCli calling main");
	await main(args);
}
