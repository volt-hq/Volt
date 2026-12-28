import { execFileSync } from "node:child_process";
import { getShellConfig } from "../../src/utils/shell.ts";

/** Let the shell read the fixture's quoted words as arguments to its printf builtin, without running Volt. */
export function parseResumeHint(hint: string, launchCwd: string): { cwd: string; argv: string[] } {
	const match = /^(?:in Git Bash, )?(?:from (.+), run |run )?(.+)$/.exec(hint);
	if (!match) throw new Error(`Invalid resume hint: ${hint}`);
	const [, directory, command] = match;
	const { shell, args } = getShellConfig();
	const output = execFileSync(shell, [...args, `printf '%s\\0' ${directory ?? "''"} ${command}`], {
		encoding: "utf8",
	});
	const [cwd, ...argv] = output.slice(0, -1).split("\0");
	return { cwd: cwd || launchCwd, argv };
}
