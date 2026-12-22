import type { AppMode } from "../core/project-trust.ts";
import { type Args, parseArgs } from "./args.ts";

export function stripCommandProfileArgs(args: readonly string[]): { args: string[]; profile?: string; error?: string } {
	const commandArgs: string[] = [];
	let profile: string | undefined;

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--profile") {
			const value = args[index + 1];
			if (value === undefined || value.startsWith("-")) {
				return { args: [...args], error: "--profile requires a value" };
			}
			profile = value;
			index++;
			continue;
		}
		commandArgs.push(arg);
	}

	return { args: commandArgs, profile };
}

export function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

export function sessionFlagError(parsed: Args): string | undefined {
	if (!parsed.fork && parsed.sessionId === undefined) return;
	const conflicts = [
		parsed.session && "--session",
		parsed.continue && "--continue",
		parsed.resume && "--resume",
		parsed.noSession && "--no-session",
	].filter(Boolean);
	if (conflicts.length)
		return `${parsed.fork ? "--fork" : "--session-id"} cannot be combined with ${conflicts.join(", ")}`;
}

const commands = new Set([
	"daemon",
	"remote",
	"store",
	"mcp",
	"config",
	"install",
	"remove",
	"uninstall",
	"update",
	"list",
]);

/** Only the native foreground owner can assert that both original streams are terminals.
 * Reparse argv at attachment instead of serializing a Map or reading project state here. */
export function interactiveLaunch(argv: string[]): Args | undefined {
	const { args, error } = stripCommandProfileArgs(argv);
	if (
		error ||
		argv.some((arg) => arg.startsWith("--api-key=")) ||
		commands.has(args[0]) ||
		(argv[0] === "lsp" && argv[1] === "audit")
	)
		return;
	const parsed = parseArgs(argv);
	if (
		resolveAppMode(parsed, true, true) !== "interactive" ||
		parsed.version ||
		parsed.help ||
		parsed.listModels !== undefined ||
		parsed.export ||
		parsed.apiKey !== undefined ||
		parsed.diagnostics.length ||
		(parsed.name !== undefined && !parsed.name.trim())
	)
		return;
	if (sessionFlagError(parsed)) return;
	return parsed;
}
