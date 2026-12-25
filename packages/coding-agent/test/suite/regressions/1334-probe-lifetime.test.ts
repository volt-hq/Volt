import { getEventListeners } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { issueReviewOrigin, prepareProbeAdmission } from "../../../src/core/review-probe/admission.ts";
import { ProbeRun } from "../../../src/core/review-probe/run.ts";
import { getReviewRun } from "../../../src/core/review-state.ts";
import { reviewWorkInput } from "../../../src/core/review-work.ts";
import { supportsProbeGit } from "../../utilities/probe-host.ts";
import { probeFixture } from "../probe-fixture.ts";

async function active(f: Awaited<ReturnType<typeof probeFixture>>, runId: string) {
	const { source, host, root } = f;
	const { settingsManager, sessionManager, modelRegistry } = source.session;
	const revoke = new AbortController();
	const token = issueReviewOrigin(source, { host, profile: "local", revoked: revoke.signal });
	const snapshot = {
		root,
		identity: { kind: "uncommitted" as const, baseTree: "a".repeat(40), headTree: "b".repeat(40) },
	};
	const admission = prepareProbeAdmission(token, {
		cwd: source.cwd,
		target: { kind: "uncommitted" },
		settingsManager,
		sessionManager,
		modelRegistry,
	})?.admit(runId, snapshot);
	if (!admission) throw new Error("Expected a grant");
	const work = Promise.withResolvers<AbortSignal>();
	const end = Promise.withResolvers<void>();
	await source.work.start(
		"review",
		reviewWorkInput("review.uncommitted", "test"),
		async ({ signal }) => {
			work.resolve(signal);
			await end.promise;
			return { outcome: "cancelled" };
		},
		{ workId: runId },
	);
	const signal = await work.promise;
	onTestFinished(async () => {
		end.resolve();
		await source.work.settled(runId);
	});
	return { admission, revoke, signal, snapshot };
}

it("checks the live tuple before each simulated side, drops late replies and never un-revokes", async () => {
	const f = await probeFixture();
	const first = await active(f, "first");
	const other = await active(f, "other");
	const a = new ProbeRun(first.admission, first.signal);
	const b = new ProbeRun(other.admission, other.signal);
	try {
		const choice = f.project.allow[0];
		expect(a.allows({ ...choice, fixtureSetId: "unknown" })).toBe(false);
		expect(a.allows(choice)).toBe(true);
		const pending = Promise.withResolvers<void>();
		const head = vi.fn();
		const reply = pending.promise.then(() => {
			if (a.allows(choice)) head();
		});
		await f.source.work.cancel("first");
		pending.resolve();
		await reply;
		expect(head).not.toHaveBeenCalled();
		expect(a.signal.aborted).toBe(true);
		expect(a.attached()).toBe(true);
		expect(b.allows(choice)).toBe(true);
		const original = f.installed.identity.manifestSha256;
		f.installed.identity.manifestSha256 = "c".repeat(64);
		expect(b.allows(choice)).toBe(false);
		f.installed.identity.manifestSha256 = original;
		expect(b.current()).toBe(false);
	} finally {
		a.dispose();
		b.dispose();
	}
});

it.each(["expiry", "trust", "settings", "policy", "directory", "read error"] as const)(
	"latches %s during work and releases all watchers",
	async (reason) => {
		const f = await probeFixture();
		const { admission, signal, revoke } = await active(f, "timer");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const watchers = getEventListeners(signal, "abort").length;
		const run = new ProbeRun(admission, signal);
		try {
			expect(run.current()).toBe(true);
			switch (reason) {
				case "expiry":
					f.host.now = () => Date.parse(f.pack.expires);
					break;
				case "trust":
					f.decisions.set(f.root, false);
					break;
				case "settings":
					f.source.session.settingsManager.setProjectTrusted(false);
					break;
				case "policy":
					f.project.allowRemote = false;
					break;
				case "directory":
					f.host.directory = () => ({ ...f.project.root, fileId: "f" });
					break;
				case "read error":
					f.host.readPolicy = () => {
						throw new Error("operator failure");
					};
					break;
			}
			vi.advanceTimersByTime(999);
			expect(run.signal.aborted).toBe(false);
			vi.advanceTimersByTime(1);
			expect(run.signal.aborted).toBe(true);
			expect(getEventListeners(signal, "abort")).toHaveLength(watchers);
			expect(getEventListeners(revoke.signal, "abort")).toHaveLength(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			run.dispose();
			vi.useRealTimers();
		}
	},
);

it("binds to the frozen revisions, and disposal prevents subsequent use", async () => {
	const f = await probeFixture();
	const { admission, signal, snapshot } = await active(f, "tree");
	const run = new ProbeRun(admission, signal);
	expect(run.checkSnapshot("tree", snapshot)).toBe(true);
	snapshot.identity.headTree = "c".repeat(40);
	expect(run.checkSnapshot("tree", snapshot)).toBe(false);
	run.dispose();
	expect(run.attached()).toBe(false);
});

it.runIf(supportsProbeGit).each(["disconnect", "revoked", "workspace_unregistered"] as const)(
	"handles %s while a direct remote review is in flight",
	async (reason) => {
		const f = await probeFixture("remote");
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		f.respond(() => {
			started.resolve();
			return reply.promise;
		});
		const id = await f.start();
		await started.promise;
		try {
			await f.connection.close(reason === "disconnect" ? undefined : { code: reason });
		} finally {
			reply.resolve();
		}
		await f.source.work.settled(id);
		const status = reason === "disconnect" ? "completed" : "cancelled";
		expect(f.source.work.get(id)?.outcome).toBe(status);
		expect(getReviewRun(f.source.session.sessionManager, id)?.status).toBe(status);
	},
);
