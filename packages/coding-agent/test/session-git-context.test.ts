import { describe, expect, it } from "vitest";
import type { GitContextProvider } from "../src/core/git-context-provider.ts";
import { SessionGitContext } from "../src/core/session/git-context.ts";

/** A provider that counts what is held on it, and whose releases throw `releaseError` when set. */
function fakeProvider(name: string) {
	const held = { subscriptions: 0, observations: 0, monitors: 0 };
	let releaseError: Error | undefined;
	const hold = (key: keyof typeof held) => {
		held[key]++;
		return () => {
			held[key]--;
			if (releaseError) throw releaseError;
		};
	};
	const provider = {
		name,
		subscribe: (_listener: unknown, options: { monitor?: boolean } = {}) => {
			const release = hold("subscriptions");
			const releaseMonitor = options.monitor === false ? undefined : hold("monitors");
			return () => {
				releaseMonitor?.();
				release();
			};
		},
		subscribeObservations: () => hold("observations"),
		retainObservation: () => hold("monitors"),
		getSnapshot: () => null,
	};
	return {
		provider: provider as unknown as GitContextProvider,
		held,
		failReleases: (error: Error) => {
			releaseError = error;
		},
	};
}

describe("SessionGitContext", () => {
	it("moves what is held through it to the provider it is replaced with", () => {
		const home = fakeProvider("home");
		const worktree = fakeProvider("worktree");
		const gitContext = new SessionGitContext(home.provider);
		gitContext.subscribe(() => {}, { monitor: false });
		gitContext.subscribeObservations(() => {});
		const release = gitContext.retainObservation();

		gitContext.replace(worktree.provider);

		expect(gitContext.provider).toBe(worktree.provider);
		expect(home.held).toEqual({ subscriptions: 0, observations: 0, monitors: 0 });
		expect(worktree.held).toEqual({ subscriptions: 1, observations: 1, monitors: 1 });
		// A release after the move releases what it holds on the new provider.
		release();
		release();
		expect(worktree.held.monitors).toBe(0);
	});

	it("moves every hold even when releasing from the previous provider throws, then throws", () => {
		const home = fakeProvider("home");
		const worktree = fakeProvider("worktree");
		const gitContext = new SessionGitContext(home.provider);
		gitContext.subscribeObservations(() => {});
		gitContext.retainObservation();
		home.failReleases(new Error("release failed"));

		expect(() => gitContext.replace(worktree.provider)).toThrow(AggregateError);

		expect(worktree.held).toEqual({ subscriptions: 0, observations: 1, monitors: 1 });
	});

	it("ends what is held through it on close, and holds nothing taken after", () => {
		const home = fakeProvider("home");
		const gitContext = new SessionGitContext(home.provider);
		const release = gitContext.retainObservation();
		gitContext.subscribe(() => {});

		gitContext.close();
		gitContext.retainObservation();
		release();

		expect(home.held).toEqual({ subscriptions: 0, observations: 0, monitors: 0 });
	});
});
