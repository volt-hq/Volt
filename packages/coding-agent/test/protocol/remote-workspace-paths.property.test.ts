import type * as Fs from "node:fs";
import type * as Path from "node:path";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { remoteProfile } from "../../src/core/protocol/profiles.ts";
import { boundScalars, textPage } from "../../src/core/protocol/projection/text.ts";
import {
	createIrohRemoteProjectionSanitizer,
	type IrohRemoteSanitizerOptions,
} from "../../src/core/remote/iroh/sanitizer.ts";

// Exercise both hosts, including a process on the redacted drive, without touching a real checkout.
const rules = vi.hoisted(() => ({ platform: "posix" as "posix" | "win32" }));
vi.mock("node:path", async (importOriginal) => {
	const path = await importOriginal<typeof Path>();
	return {
		...path,
		isAbsolute: (value: string) => path[rules.platform].isAbsolute(value),
		relative: (from: string, to: string) => path[rules.platform].relative(from, to),
		resolve: (...paths: string[]) => path[rules.platform].resolve(...paths),
		get sep() {
			return path[rules.platform].sep;
		},
	};
});
vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	realpathSync: (path: string) => path,
}));

afterEach(() => {
	rules.platform = "posix";
	vi.restoreAllMocks();
});

function stream(redaction: IrohRemoteSanitizerOptions) {
	const profile = remoteProfile({ grant: { schemaVersion: 1, revision: 1, capabilities: [] }, redaction });
	const redactor = profile.redactor();
	return {
		projection: profile.projection,
		send(data: unknown) {
			const sent = redactor.redact({ type: "result", queryId: "q", data });
			if (sent?.type !== "result") throw new Error("Expected a result");
			return sent.data;
		},
	};
}

const cases = [
	{ root: "/workspace/foo" },
	{ root: "/workspace" },
	{ root: "/app" },
	{ root: "/" },
	{ root: "/home/bob/repo" },
	{ root: "D:\\repo" },
	{ root: "D:\\" },
	{ root: "/workspace/foo", checkout: "/trees/topic" },
	{ root: "/trees/topic", parent: "/workspace", remote: "/workspace/app" },
	{ root: "/trees/topic", parent: "/workspace/foo", remote: "/workspace/app" },
];

it.each(cases)(
	"keeps the suffix through projection and send: %o",
	({ root, checkout, parent, remote = "/workspace" }) => {
		const windows = root.startsWith("D:");
		rules.platform = windows ? "win32" : "posix";
		vi.spyOn(process, "cwd").mockReturnValue(windows ? "D:\\working" : "/working");
		const { projection, send } = stream({
			workspacePath: checkout ?? root,
			additionalRedactedPaths: checkout ? [root] : parent ? [parent] : [],
			remoteWorkspacePath: remote,
		});
		const sep = windows ? "\\" : "/";
		const whole = root.endsWith(sep);
		const samples = fc.tuple(
			fc.constantFrom("", "edit ", "source=", "open: ", "(", '"', "see ", "'"),
			fc.constantFrom("foo", "app", "src", "docs", "lib", "pkg", "project", "test"),
			fc.constantFrom("a.ts", "__init__.py", "page.tsx", "café.json", "README.md"),
		);
		fc.assert(
			fc.property(samples, ([lead, folder, file]) => {
				const suffix = `${folder}/${file}`;
				const path = `${root}${whole ? "" : sep}${suffix}`;
				const actual = send(projection.source({ path, text: lead + path }));
				expect(actual).toEqual({
					path: `${remote}/${suffix}`,
					text: lead + (whole ? path : `${remote}${sep}${suffix}`),
				});
			}),
			{ seed: 1581, numRuns: 5000 },
		);
	},
);

it("matches a single POSIX name at path starts, including in URLs, JSON and cut text", () => {
	const { projection, send } = stream({ workspacePath: "/app" });
	for (const before of ["", " ", "x'", 'r"', "(", "[", "=", "x:", ",", "file://"]) {
		expect(send(projection.source(`${before}/app/app/main.py`))).toBe(`${before}/workspace/app/main.py`);
	}
	for (const text of ["src/app/page.tsx", "/srv/app/x.ts", "https://x.dev/app/x", "-I/app/include"]) {
		expect(send(projection.source(text))).toBe(text);
	}
	expect(send(projection.sourceCut(String.raw`"\/app\/main.py … /ap… src/ap…"`))).toBe(
		String.raw`"/workspace\/main.py … … src/ap…"`,
	);
});

it("keeps a whole root repeated below itself but replaces independently written roots", () => {
	const { projection, send } = stream({ workspacePath: "/workspace/foo" });
	const text = "edit /workspace/foo/workspace/foo/a.py, /workspace/foo/foo/b.py";
	expect(send(projection.source(text))).toBe("edit /workspace/workspace/foo/a.py, /workspace/foo/b.py");
	const host = stream({ workspacePath: "/tmp/volt-820/workspace" });
	const root = "/tmp/volt-820/workspace";
	expect(host.send(host.projection.source(`${root}${root}/a.py`))).toBe(`/workspace${root}/a.py`);
	// #820, fast-check seed 1028162118: a second root follows a file name with no delimiter.
	const adjacent = `${root}/src/a.ts${root} `;
	expect(host.send(adjacent)).toBe("/workspace/src/a.ts/workspace ");
	expect(host.send(host.projection.source(adjacent))).toBe("/workspace/src/a.ts/workspace ");
	expect(host.send(`${host.projection.source(root)}${root}`)).toBe("/workspace/workspace");
});

it("reserves the mark for mapped paths, including keys, without trusting raw text or other paths", () => {
	const { projection, send } = stream({ workspacePath: "/workspace/foo", additionalRedactedPaths: ["/private/repo"] });
	const path: string = "/workspace/foo/foo/a.py";
	const marked = projection.source(path);
	expect(marked).toBe("/\ufdd0workspace/foo/a.py");
	expect(send(projection.source({ id: path, key: path, toolCallId: path }))).toEqual({
		id: "/workspace/foo/a.py",
		key: "/workspace/foo/a.py",
		toolCallId: "/workspace/foo/a.py",
	});
	expect(send(projection.source({ path: "/\ufdd0workspace/foo/a.py", text: "/priv\ufdd0ate/repo/a" }))).toEqual({
		path: "/workspace/a.py",
		text: "/workspace/a",
	});
	expect(
		send({
			path: `${marked} /private/repo/b`,
			nested: { [marked]: 1, [path]: 2 },
			text: `\ufdd0${marked} /private/repo/b`,
		}),
	).toEqual({
		path: "/workspace/foo/a.py /workspace/b",
		nested: { "/workspace/foo/a.py": 1, "/workspace/foo/a.py (2)": 2 },
		text: "/workspace/foo/a.py /workspace/b",
	});
	expect(send({ path: "/\ufdd0workspace/../private/repo/z" })).toEqual({ path: "/workspace/z" });
	expect(send(projection.sourceCut(`${path} … /pri…`))).toBe("/workspace/foo/a.py … …");
});

it("keeps each side of a cut in a mapped worktree path, including at a host root boundary", () => {
	const { projection, send } = stream({
		workspacePath: "/trees/topic",
		additionalRedactedPaths: ["/workspace", "/app"],
		remoteWorkspacePath: "/workspace/app",
	});
	const text = projection.source("/trees/topic/app/a");
	const visible = "/workspace/app/app/a";
	for (let at = 1; at < visible.length; at++) {
		expect(send(boundScalars(text, at, true).text)).toBe(visible.slice(0, at));
		expect(send(textPage(text, at, 100, true).text)).toBe(visible.slice(at));
	}
	const local = "/\ufdd0workspace";
	expect(textPage(local, 1, 1, false)).toEqual({
		text: "\ufdd0",
		offset: 1,
		nextOffset: 2,
		totalScalars: local.length,
	});
});

it("fits the wire, not the temporary marks, to the exact byte limit", () => {
	const shown = { type: "result", queryId: "q", data: "/workspace/foo/a.py" } as const;
	const frameBytes = Buffer.byteLength(JSON.stringify(shown));
	const profile = remoteProfile({
		grant: { schemaVersion: 1, revision: 1, capabilities: [] },
		redaction: { workspacePath: "/workspace/foo" },
		limits: { frameBytes },
	});
	const projected = profile.projection.source("/workspace/foo/foo/a.py");
	const redactor = profile.redactor();
	expect(redactor.redact({ ...shown, data: projected })).toEqual(shown);
	expect(redactor.redact({ ...shown, data: `${projected}!` })).toMatchObject({ type: "query_error" });
});

it("keeps workspace files, but not a parent checkout's host files, and leaves the SDK unmarked", () => {
	const options = { workspacePath: "/trees/topic", additionalRedactedPaths: ["/workspace/foo"] };
	const { projection, send } = stream(options);
	for (const [name, placeholder] of [
		["sessions/a.jsonl", "[redacted session file]"],
		["volt-bash-a.log", "[redacted bash output path]"],
		["Volt-session-a.html", "[redacted export path]"],
	]) {
		const file = `/trees/topic/${name}`;
		const other = `/workspace/foo/${name}`;
		expect(send(projection.source({ path: file, text: file, otherPath: other, other }))).toEqual({
			path: `/workspace/${name}`,
			text: `/workspace/${name}`,
			otherPath: placeholder,
			other: placeholder,
		});
	}
	const sdk = createIrohRemoteProjectionSanitizer(options);
	expect(sdk.sanitizeValue({ path: "/workspace/foo/src/a.ts", text: "/trees/topic/a" })).toEqual({
		path: "/workspace/foo/src/a.ts",
		text: "/workspace/a",
	});
});
