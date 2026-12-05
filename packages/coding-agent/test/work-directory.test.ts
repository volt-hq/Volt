import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { foldWorkDirectory, WORK_DIRECTORY_ENTRY_TYPE } from "../src/core/work-directory.ts";

let next = 0;
function custom(customType: string, data: unknown): SessionEntry {
	next++;
	return {
		type: "custom",
		id: `e${next}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		customType,
		data,
	} as SessionEntry;
}

const worktree = (path: string) =>
	custom(WORK_DIRECTORY_ENTRY_TYPE, { path, worktreeRoot: path, managed: false, created: false });

describe("foldWorkDirectory", () => {
	it("is undefined for a branch that never moved", () => {
		expect(foldWorkDirectory([custom("other", { path: "/x" })])).toBeUndefined();
	});

	it("takes the latest entry on the branch", () => {
		expect(foldWorkDirectory([worktree("/wt/a"), worktree("/wt/b")])).toEqual({
			path: "/wt/b",
			worktreeRoot: "/wt/b",
			managed: false,
			created: false,
		});
		// Moving home records the home directory without a worktree.
		const home = custom(WORK_DIRECTORY_ENTRY_TYPE, { path: "/repo", managed: false, created: false });
		expect(foldWorkDirectory([worktree("/wt/a"), home])).toEqual({ path: "/repo", managed: false, created: false });
	});

	it("skips entries that are not well-formed", () => {
		const malformed = [
			custom(WORK_DIRECTORY_ENTRY_TYPE, undefined),
			custom(WORK_DIRECTORY_ENTRY_TYPE, { path: "", managed: false, created: false }),
			custom(WORK_DIRECTORY_ENTRY_TYPE, { path: "/wt/c", managed: "no", created: false }),
			// A created or managed worktree names its checkout.
			custom(WORK_DIRECTORY_ENTRY_TYPE, { path: "/wt/d", managed: true, created: true }),
		];
		expect(foldWorkDirectory([worktree("/wt/a"), ...malformed])?.path).toBe("/wt/a");
	});

	it("sees only the entries of the branch it is given", () => {
		const shared = worktree("/wt/a");
		expect(foldWorkDirectory([shared, worktree("/wt/left")])?.path).toBe("/wt/left");
		expect(foldWorkDirectory([shared])?.path).toBe("/wt/a");
	});
});
