/**
 * The CLI's app startup, loaded by `cli.ts` for every command other than `--version`.
 */
import { handleLspAuditCommand } from "./cli/lsp-audit.ts";
import { configureHttpDispatcher, deferHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";

export async function runCli(args: string[]): Promise<void> {
	if (await handleLspAuditCommand(args)) return;
	// Configure undici only for normal startup, never for an offline audit.
	if (process.stdin.isTTY && process.stdout.isTTY && args.length === 0) deferHttpDispatcher();
	else configureHttpDispatcher();
	await main(args);
}
