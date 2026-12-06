/**
 * Variables Volt never carries: no process Volt starts inherits them, whichever
 * environment Volt runs with.
 *
 * - `OSC7577_TOKEN`: a terminal's Program Resume (OSC 7577) token. Whoever holds
 *   it can register a command the terminal runs later as the user, so the
 *   protocol has a program that runs tools keep it from what it starts.
 *
 * `main` removes them from the process's environment as it starts; voltd removes
 * them again wherever it adopts a new environment (the login shell's), and no
 * worker's environment carries them.
 */
export const UNCARRIED_ENVIRONMENT: readonly string[] = ["OSC7577_TOKEN"];

/** Remove every variable Volt never carries from `env`, in place. */
export function removeUncarriedEnvironment(env: Record<string, string | undefined>): void {
	for (const name of UNCARRIED_ENVIRONMENT) {
		delete env[name];
	}
}
