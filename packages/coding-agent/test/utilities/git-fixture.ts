import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll } from "vitest";

/**
 * Build a relocatable repository once per suite. Only return immutable metadata, never paths into the seed.
 * Copy the whole directory, including .git: no shared refs, index, objects, hardlinks or linked worktrees.
 */
export function gitFixture<T>(initialize: (cwd: string) => T, ignoredDirectory?: string): (cwd: string) => T {
	// Some cases temporarily redirect TMPDIR to a directory they remove before the next case.
	const parent = tmpdir();
	let seed: { directory: string; value: T } | undefined;
	afterAll(() => {
		if (seed) rmSync(seed.directory, { recursive: true, force: true, maxRetries: 10 });
	});
	return (cwd) => {
		// Preserve `git add .` if the harness supplied files beyond the fixture's .gitignore.
		if (
			existsSync(cwd) &&
			readdirSync(cwd, { withFileTypes: true }).some((file) => file.name !== ignoredDirectory || !file.isDirectory())
		) {
			return initialize(cwd);
		}
		if (!seed) {
			const directory = mkdtempSync(join(parent, "volt-git-seed-"));
			try {
				seed = { directory, value: initialize(directory) };
			} catch (error) {
				rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
				throw error;
			}
		}
		cpSync(seed.directory, cwd, {
			recursive: true,
			force: false,
			errorOnExist: true,
			// Git's detached maintenance can hold this lock after a commit returns, and drop it during the copy.
			filter: (source) => basename(source) !== "maintenance.lock",
		});
		return seed.value;
	};
}
