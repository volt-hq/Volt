import { win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveLspLaunch } from "../src/core/lsp/command-resolver.ts";
import {
	type ExecutableProbe,
	findNativeWindowsProgram,
	findWindowsProgram,
	programPath,
} from "../src/utils/find-program.ts";

const FOLDER = "C:\\repo";
const PATHEXT = ".com;.exe;.bat;.cmd";

/** A disk with these files and nothing else. As on Windows, case does not matter. */
function disk(files: { executable?: readonly string[]; unusable?: readonly string[] }): ExecutableProbe {
	const has = (paths: readonly string[] | undefined, path: string) =>
		paths?.some((file) => file.toLowerCase() === path.toLowerCase()) === true;
	return (path) => (has(files.executable, path) ? "executable" : has(files.unusable, path) ? "unusable" : "missing");
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("a bare name on Windows", () => {
	/** The folder a program starts in: one given as an option, and the process's own without one. */
	const folders = [
		{ title: "the folder given", cwd: FOLDER, folder: FOLDER },
		{ title: "the process's folder", cwd: undefined, folder: win32.resolve("") },
	];
	const files = [".com", ".exe", ".bat", ".cmd"].flatMap((ending) => [
		{ name: "tool", file: `tool${ending}` },
		{ name: `tool${ending}`, file: `tool${ending}` },
	]);
	const cases = folders.flatMap((folder) => files.map((file) => ({ ...folder, ...file })));

	it.each(cases)("$name is never $file of $title, whatever PATH looks like", ({ cwd, folder, name, file }) => {
		const inFolder = win32.join(folder, file);
		const onPath = win32.join("C:\\tools", file);
		const paths = [
			"C:\\tools",
			'"C:\\tools"',
			"relative;.;..;C:\\tools",
			`;;"";C:\\tools;`,
			"C:relative;C:\\empty;C:\\tools",
		];
		for (const PATH of paths) {
			const environment = { PATH, PATHEXT };
			// Where every relative entry would lead.
			const hidden = ["", "relative", ".."].map((entry) => win32.join(folder, entry, file));
			const both = { cwd, environment, probeExecutable: disk({ executable: [...hidden, inFolder, onPath] }) };
			const only = { cwd, environment, probeExecutable: disk({ executable: [...hidden, inFolder] }) };
			expect(findWindowsProgram(name, both)).toBe(onPath);
			expect(findWindowsProgram(name, only)).toBeUndefined();
			// Node's own spawn starts no batch files.
			const native = /\.(?:com|exe)$/.test(file) ? onPath : undefined;
			expect(findNativeWindowsProgram(name, both)).toBe(native);
			expect(findNativeWindowsProgram(name, only)).toBeUndefined();
		}
	});

	it.each([
		{
			title: "the first folder on PATH wins, then the first ending",
			executable: ["C:\\a\\tool.cmd", "C:\\b\\tool.exe", "C:\\a\\tool.bat"],
			found: "C:\\a\\tool.bat",
		},
		{
			title: "a file that cannot be read gives way to an executable behind it",
			executable: ["C:\\b\\tool.cmd"],
			unusable: ["C:\\a\\tool.exe"],
			found: "C:\\b\\tool.cmd",
		},
		{
			title: "a lone file that cannot be read is started, as an app execution alias is",
			unusable: ["C:\\b\\tool.exe"],
			found: "C:\\b\\tool.exe",
		},
		{
			title: "a file without an ending comes after every ending in every folder",
			executable: ["C:\\a\\tool", "C:\\b\\tool.cmd"],
			found: "C:\\b\\tool.cmd",
		},
		{ title: "a file without an ending is found", executable: ["C:\\b\\tool"], found: "C:\\b\\tool" },
		{
			title: "a file without an ending comes before one that cannot be read",
			executable: ["C:\\b\\tool"],
			unusable: ["C:\\a\\tool.exe"],
			found: "C:\\b\\tool",
		},
		{ title: "a folder of that very name is no program", unusable: ["C:\\a\\tool"], found: undefined },
		{
			title: "another ending is tried as it is after every ending",
			name: "server.js",
			executable: ["C:\\a\\server.js", "C:\\b\\server.js.cmd"],
			found: "C:\\b\\server.js.cmd",
		},
		{
			title: "an ending from PATHEXT is tried as it is first",
			name: "tool.exe",
			executable: ["C:\\a\\tool.exe.com", "C:\\a\\tool.exe"],
			found: "C:\\a\\tool.exe",
		},
		{
			title: "an empty ending in PATHEXT admits a file without one",
			pathExt: ".exe;;.cmd",
			executable: ["C:\\a\\tool.cmd", "C:\\a\\tool"],
			found: "C:\\a\\tool",
		},
	])("$title", ({ name = "tool", pathExt = PATHEXT, executable, unusable, found }) => {
		expect(
			findWindowsProgram(name, {
				cwd: FOLDER,
				environment: { Path: "C:\\a;C:\\b", PathExt: pathExt },
				probeExecutable: disk({ executable, unusable }),
			}),
		).toBe(found);
	});

	it("is looked up on the PATH the program gets, or on Volt's when it gets none", () => {
		vi.stubEnv("PATH", "C:\\volt");
		vi.stubEnv("PATHEXT", ".cmd");
		const probeExecutable = disk({
			executable: ["C:\\volt\\tool.cmd", "C:\\child\\tool.cmd", "C:\\child\\tool.exe"],
		});
		expect(findWindowsProgram("tool", { environment: { PATH: "C:\\child" }, probeExecutable })).toBe(
			"C:\\child\\tool.cmd",
		);
		expect(findWindowsProgram("tool", { environment: { PATH: "C:\\child", PATHEXT }, probeExecutable })).toBe(
			"C:\\child\\tool.exe",
		);
		expect(findWindowsProgram("tool", { environment: {}, probeExecutable })).toBe("C:\\volt\\tool.cmd");
		expect(findWindowsProgram("tool", { probeExecutable })).toBe("C:\\volt\\tool.cmd");
		// An MCP server's `env` with `Path` stands beside the `PATH` it would inherit.
		expect(
			findWindowsProgram("tool", { environment: { PATH: "C:\\volt", Path: "C:\\child" }, probeExecutable }),
		).toBe("C:\\child\\tool.cmd");
	});
});

describe("an explicit path on Windows", () => {
	it.each([".\\tool", "repo\\..\\tool", "./tool", "C:\\repo\\tool", "C:tool"])(
		"%s is looked up at that place only",
		(name) => {
			const environment = { PATH: "C:\\tools", PATHEXT };
			const probe = (executable: string[], unusable: string[] = []) => ({
				cwd: FOLDER,
				environment,
				probeExecutable: disk({ executable, unusable }),
			});
			expect(findWindowsProgram(name, probe(["C:\\repo\\tool", "C:\\repo\\tool.cmd"]))).toBe("C:\\repo\\tool.cmd");
			expect(findWindowsProgram(name, probe(["C:\\repo\\tool"]))).toBe("C:\\repo\\tool");
			expect(findWindowsProgram(name, probe(["C:\\tools\\tool.exe"], ["C:\\repo\\tool.exe"]))).toBeUndefined();
		},
	);
});

describe("programPath", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const setPlatform = (value: NodeJS.Platform) =>
		Object.defineProperty(process, "platform", { configurable: true, value });

	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
	});

	it.each(["linux", "darwin"] as const)("leaves every name as it is on %s", (system) => {
		setPlatform(system);
		for (const name of ["git", "./git", "/usr/bin/git"]) expect(programPath(name, { PATH: "" })).toBe(name);
	});

	it("gives a path that cannot exist for a name PATH does not have, and keeps explicit paths, on Windows", () => {
		setPlatform("win32");
		expect(programPath("volt-missing", { PATH: "C:\\volt-missing-folder" })).toBe(
			win32.join(process.execPath, "volt-missing"),
		);
		for (const name of [".\\git", "dir\\git", "C:\\git\\git.exe"]) expect(programPath(name)).toBe(name);
	});
});

describe("a language server on Windows", () => {
	it("is not found in the project through an empty PATH entry", () => {
		const launch = resolveLspLaunch(["server"], {
			projectCwd: FOLDER,
			platform: "win32",
			environment: { PATH: ';"";C:\\tools;', PATHEXT },
			probeExecutable: disk({ executable: ["C:\\repo\\server.exe", "C:\\tools\\server.exe"] }),
		});
		expect(launch.resolvedExecutable).toBe("C:\\tools\\server.exe");
	});
});
