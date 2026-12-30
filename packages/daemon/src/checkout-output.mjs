// Run only from the trusted source launcher. Rust holds the checkout leases
// and verifies Git ownership. No shell, project settings or extensions here.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { WorkspaceRoot } from "./src/core/workspace-fs/index.ts";
import { checkRegenerableOutput, classifyWorktreeStatus } from "./src/daemon/worktree-lifecycle.ts";
import { DEFAULT_REGENERABLE_IGNORED } from "./src/daemon/state.ts";

const input = JSON.parse(readFileSync(0, "utf8"));
const { path } = input;
if (!isAbsolute(path) || realpathSync.native(path) !== path) throw new Error("Checkout moved");

async function run() {
	if (input.operation === "released") {
		// Only a positively released, daemon-created checkout reaches this path.
		// Recheck both identities against the Rust pins before touching the child.
		const parent = dirname(path);
		const same = (name, expected) => {
			const stat = lstatSync(name, { bigint: true });
			return stat.isDirectory() && String(stat.dev) === expected.dev && String(stat.ino) === expected.ino;
		};
		const root = new WorkspaceRoot(parent);
		try {
			if (!same(parent, input.parent) || !same(path, input.target)) return false;
			await root.remove(basename(path), { recursive: true });
			return true;
		} finally {
			root.close();
		}
	}
	if (input.operation !== "ignored") return false;
	const patterns = input.patterns === undefined ? DEFAULT_REGENERABLE_IGNORED : input.patterns;
	if (!Array.isArray(patterns) || patterns.length > 100 ||
		!patterns.every((p) => typeof p === "string" && p.trim().length > 0 && p.length <= 256)) return false;
	const tracked = input.index.split("\0").filter(Boolean).map((entry) => entry.slice(entry.indexOf("\t") + 1));
	const result = classifyWorktreeStatus(input.status, patterns, tracked);
	return result.clean && checkRegenerableOutput(path, result.regenerablePaths, { remove: input.strip === true });
}
process.stdout.write(JSON.stringify(await run()));
