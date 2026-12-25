import type { ChildProcess } from "node:child_process";
import type * as Fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const child = { pid: 4242 };
	const syncResult = { status: 0, stdout: "", stderr: "" };
	const nodeSpawn = vi.fn(() => child);
	const nodeSpawnSync = vi.fn(() => syncResult);
	const crossSpawn = Object.assign(
		vi.fn(() => child),
		{ sync: vi.fn(() => syncResult) },
	);
	/** Where the files of the made-up drive `V:` are, while a test has one. */
	const drive: { root: string | undefined } = { root: undefined };
	return { child, crossSpawn, drive, nodeSpawn, nodeSpawnSync, syncResult };
});

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: mocks.nodeSpawn,
		spawnSync: mocks.nodeSpawnSync,
	};
});

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof Fs>();
	const onDisk = (path: string) =>
		mocks.drive.root !== undefined && path.startsWith("V:\\")
			? `${mocks.drive.root}/${path.slice("V:\\".length).toLowerCase().replaceAll("\\", "/")}`
			: path;
	return {
		...actual,
		statSync: (path: string) => actual.statSync(onDisk(path)),
		openSync: (path: string, flags: string) => actual.openSync(onDisk(path), flags),
	};
});

vi.mock("cross-spawn", () => ({ default: mocks.crossSpawn }));

import { spawnProcess, spawnProcessSync } from "../src/utils/child-process.ts";

describe("background child process launchers", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("always hides asynchronous subprocess windows", () => {
		const child = spawnProcess(process.execPath, ["arg"], { stdio: "ignore", windowsHide: false });
		const spawn = process.platform === "win32" ? mocks.crossSpawn : mocks.nodeSpawn;

		expect(child).toBe(mocks.child as unknown as ChildProcess);
		expect(spawn).toHaveBeenCalledWith(process.execPath, ["arg"], {
			stdio: "ignore",
			windowsHide: true,
		});
	});

	it("always hides synchronous subprocess windows", () => {
		const result = spawnProcessSync(process.execPath, ["arg"], {
			encoding: "utf8",
			stdio: "pipe",
			windowsHide: false,
		});
		const spawnSync = process.platform === "win32" ? mocks.crossSpawn.sync : mocks.nodeSpawnSync;

		expect(result).toBe(mocks.syncResult);
		expect(spawnSync).toHaveBeenCalledWith(process.execPath, ["arg"], {
			encoding: "utf8",
			stdio: "pipe",
			windowsHide: true,
		});
	});
});

describe("the program a launcher starts", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const setPlatform = (value: NodeJS.Platform) =>
		Object.defineProperty(process, "platform", { configurable: true, value });

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.drive.root = mkdtempSync(join(tmpdir(), "volt-child-process-"));
		setPlatform("win32");
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		rmSync(mocks.drive.root!, { recursive: true, force: true });
		mocks.drive.root = undefined;
	});

	/** Put files on the drive `V:`, by path without the drive. */
	function writeDrive(files: Record<string, string>): void {
		for (const [path, content] of Object.entries(files)) {
			const file = join(mocks.drive.root!, ...path.split("\\"));
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, content);
		}
	}

	/** Every launcher's start of `command` in `V:\repo`: what cross-spawn got, or how the program is reported missing. */
	function start(command: string, args: string[] = ["a", "b c"]): string[] | "missing" {
		const options = { cwd: "V:\\repo", env: { PATH: "V:\\bin;V:\\more", PATHEXT: ".com;.exe;.bat;.cmd" } };
		vi.clearAllMocks();
		const child = spawnProcess(command, args, { ...options, stdio: "ignore" });
		const result = spawnProcessSync(command, args, { ...options, encoding: "utf8" });
		if (mocks.crossSpawn.mock.calls.length === 0) {
			// Node writes an asynchronous start's error from `spawnfile`.
			expect(child.spawnfile).toBe(command);
			expect(result.error).toMatchObject({
				message: `spawnSync ${command} ENOENT`,
				code: "ENOENT",
				syscall: `spawnSync ${command}`,
				path: command,
			});
			for (const spawn of [mocks.nodeSpawn, mocks.nodeSpawnSync]) {
				expect(spawn).toHaveBeenCalledExactlyOnceWith(
					win32.join(process.execPath, "missing"),
					args,
					expect.objectContaining(options),
				);
			}
			return "missing";
		}
		expect(mocks.nodeSpawn).not.toHaveBeenCalled();
		expect(mocks.nodeSpawnSync).not.toHaveBeenCalled();
		expect(mocks.crossSpawn).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			expect.any(Array),
			expect.objectContaining(options),
		);
		expect(mocks.crossSpawn.sync.mock.calls).toEqual([
			[...(mocks.crossSpawn.mock.calls[0] as unknown[]).slice(0, 2), expect.objectContaining(options)],
		]);
		const [program, programArgs] = mocks.crossSpawn.mock.calls[0] as unknown as [string, string[]];
		return [program, ...programArgs];
	}

	it("is what the caller named, on macOS and Linux", () => {
		writeDrive({ "bin\\tool.exe": "MZ" });
		const env = { PATH: "V:\\bin" };
		for (const system of ["linux", "darwin"] as const) {
			setPlatform(system);
			for (const command of ["tool", "./tool", "/usr/bin/tool"]) {
				vi.clearAllMocks();
				spawnProcess(command, ["a"], { cwd: "/repo", env, stdio: "ignore" });
				spawnProcessSync(command, ["a"], { cwd: "/repo", env, encoding: "utf8" });
				expect(mocks.nodeSpawn.mock.calls).toEqual([
					[command, ["a"], { cwd: "/repo", env, stdio: "ignore", windowsHide: true }],
				]);
				expect(mocks.nodeSpawnSync.mock.calls).toEqual([
					[command, ["a"], { cwd: "/repo", env, encoding: "utf8", windowsHide: true }],
				]);
			}
		}
		expect(mocks.crossSpawn).not.toHaveBeenCalled();
		expect(mocks.crossSpawn.sync).not.toHaveBeenCalled();
	});

	it.each([".com", ".exe", ".bat", ".cmd"])("is the %s file on PATH, not the one in its folder", (ending) => {
		writeDrive({ [`repo\\tool${ending}`]: "in the folder" });
		expect(start("tool")).toBe("missing");
		expect(start(`tool${ending}`)).toBe("missing");
		writeDrive({ [`more\\tool${ending}`]: "on PATH" });
		expect(start("tool")).toEqual([`V:\\more\\tool${ending}`, "a", "b c"]);
		expect(start(`tool${ending}`)).toEqual([`V:\\more\\tool${ending}`, "a", "b c"]);
		// cross-spawn drops quotes too.
		expect(start('"tool"')).toEqual([`V:\\more\\tool${ending}`, "a", "b c"]);
	});

	it.each([".\\tool", "dir\\tool", "V:\\repo\\tool"])(
		"is %s as given, for a batch file beside a shell script",
		(path) => {
			// As npm writes them. No `sh` is on PATH.
			for (const folder of ["repo", "repo\\dir"]) {
				writeDrive({ [`${folder}\\tool`]: "#!/bin/sh\n", [`${folder}\\tool.cmd`]: "@echo off\r\n" });
			}
			expect(start(path)).toEqual([path, "a", "b c"]);
			expect(start(`${path}.cmd`)).toEqual([`${path}.cmd`, "a", "b c"]);
		},
	);

	it("is an explicit path as given when nothing is there, which cross-spawn reports", () => {
		expect(start(".\\tool")).toEqual([".\\tool", "a", "b c"]);
	});

	it("is the batch file of a script, whose own interpreter does not matter", () => {
		for (const folder of ["repo", "more"]) {
			writeDrive({
				[`${folder}\\server.js`]: "#!/usr/bin/env node\n",
				[`${folder}\\server.js.cmd`]: "@echo off\r\n",
			});
		}
		expect(start(".\\server.js")).toEqual([".\\server.js", "a", "b c"]);
		expect(start("server.js")).toEqual(["V:\\more\\server.js.cmd", "a", "b c"]);
	});

	it.each([
		{ title: "found by env", line: "#!/usr/bin/env node" },
		{ title: "named by path", line: "#! /usr/local/bin/node\r" },
	])("is a script's interpreter on PATH, $title, with the script as its first argument", ({ line }) => {
		for (const folder of ["repo", "more"]) {
			writeDrive({ [`${folder}\\server.js`]: `${line}\nserve();\n`, [`${folder}\\tool`]: `${line}\n` });
		}
		writeDrive({ "repo\\node.cmd": "in the folder", "repo\\node.exe": "in the folder" });
		expect(start(".\\server.js")).toBe("missing");
		expect(start("server.js")).toBe("missing");
		writeDrive({ "bin\\node.exe": "MZ" });
		expect(start(".\\server.js")).toEqual(["V:\\bin\\node.exe", "V:\\repo\\server.js", "a", "b c"]);
		expect(start("server.js")).toEqual(["V:\\bin\\node.exe", "V:\\more\\server.js", "a", "b c"]);
		expect(start("tool")).toEqual(["V:\\bin\\node.exe", "V:\\more\\tool", "a", "b c"]);
	});

	it("is never a script: an interpreter that is one itself leads to its own interpreter", () => {
		writeDrive({
			"repo\\run.js": "#!/usr/bin/env runner\n",
			"repo\\node.exe": "in the folder",
			"bin\\runner": "#!/usr/bin/env node\n",
			"bin\\node.exe": "MZ",
			"bin\\loop": "#!/usr/bin/env pool\n",
			"bin\\pool": "#!/usr/bin/env loop\n",
		});
		expect(start(".\\run.js")).toEqual(["V:\\bin\\node.exe", "V:\\bin\\runner", "V:\\repo\\run.js", "a", "b c"]);
		expect(start("loop")).toBe("missing");
	});

	it("is not looked for by an interpreter's options, as cross-spawn reads the line", () => {
		writeDrive({ "repo\\sh -e.cmd": "in the folder", "repo\\tool": "#!/bin/sh -e\n", "bin\\sh.exe": "MZ" });
		expect(start(".\\tool")).toBe("missing");
	});
});
