import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveReadPath, resolveToCwd } from "../src/core/tools/path-utils.ts";
import { createWriteTool } from "../src/core/tools/write.ts";
import { getShellConfig } from "../src/utils/shell.ts";
import { getShellPathMapping, mapShellPath, parseShellPathMapping } from "../src/utils/shell-paths.ts";

const GIT_BASH_PROBE = [
	"MINGW64_NT-10.0-26200",
	"Prefix              Type         Flags",
	"/                   user         binmode",
	"C:/Program Files/Git on / type ntfs (binary,noacl,auto)",
	"C:/Program Files/Git/usr/bin on /bin type ntfs (binary,noacl,auto)",
	"C:/Users/me/AppData/Local/Temp on /tmp type ntfs (binary,noacl,posix=0,usertemp)",
	"C: on /c type ntfs (binary,noacl,posix=0,user,noumount,auto)",
	"",
].join("\r\n");

const CYGWIN_PROBE = [
	"CYGWIN_NT-10.0-26200",
	"Prefix              Type         Flags",
	"/cygdrive           user         binary,posix=0",
	"C:/cygwin64/bin on /usr/bin type ntfs (binary,auto)",
	"C:/cygwin64/lib on /usr/lib type ntfs (binary,auto)",
	"C:/cygwin64 on / type ntfs (binary,auto)",
	"C: on /cygdrive/c type ntfs (binary,posix=0,user,noumount,auto)",
	"",
].join("\n");

describe("parseShellPathMapping and mapShellPath", () => {
	it("maps Git Bash mounts, drives, and the root as Git Bash does", () => {
		const mapping = parseShellPathMapping(GIT_BASH_PROBE);
		if (!mapping) throw new Error("expected a Git Bash mapping");
		expect(mapping.kind).toBe("msys");
		expect(parseShellPathMapping(GIT_BASH_PROBE.replace("MINGW64_NT", "MSYS_NT"))?.kind).toBe("msys");
		expect(mapShellPath(mapping, "/tmp/probe.txt")).toBe("C:\\Users\\me\\AppData\\Local\\Temp\\probe.txt");
		expect(mapShellPath(mapping, "/tmp")).toBe("C:\\Users\\me\\AppData\\Local\\Temp");
		expect(mapShellPath(mapping, "/c/Users/me/probe.txt")).toBe("C:\\Users\\me\\probe.txt");
		expect(mapShellPath(mapping, "/c")).toBe("C:\\");
		// A drive missing from the mount table is still a drive under the cygdrive prefix.
		expect(mapShellPath(mapping, "/d/work/x")).toBe("D:\\work\\x");
		expect(mapShellPath(mapping, "/bin/ls")).toBe("C:\\Program Files\\Git\\usr\\bin\\ls");
		// A mount matches whole path segments only.
		expect(mapShellPath(mapping, "/tmpx/a")).toBe("C:\\Program Files\\Git\\tmpx\\a");
		expect(mapShellPath(mapping, "/usr/share/a/../b")).toBe("C:\\Program Files\\Git\\usr\\share\\b");
		// `..` applies before mounts match, as in the shell.
		expect(mapShellPath(mapping, "/tmp/../c/x")).toBe("C:\\x");
	});

	it("maps Cygwin drives under /cygdrive only", () => {
		const mapping = parseShellPathMapping(CYGWIN_PROBE);
		if (!mapping) throw new Error("expected a Cygwin mapping");
		expect(mapping.kind).toBe("cygwin");
		expect(mapShellPath(mapping, "/cygdrive/c/Users/me/x")).toBe("C:\\Users\\me\\x");
		expect(mapShellPath(mapping, "/cygdrive/e/x")).toBe("E:\\x");
		expect(mapShellPath(mapping, "/usr/bin/bash")).toBe("C:\\cygwin64\\bin\\bash");
		expect(mapShellPath(mapping, "/c/x")).toBe("C:\\cygwin64\\c\\x");
		expect(mapShellPath(mapping, "/tmp/x")).toBe("C:\\cygwin64\\tmp\\x");
	});

	it("leaves paths that are not POSIX absolute alone", () => {
		const mapping = parseShellPathMapping(GIT_BASH_PROBE);
		if (!mapping) throw new Error("expected a Git Bash mapping");
		for (const path of ["relative/x", "C:/x", "C:\\x", "//server/share/x", "~/x"]) {
			expect(mapShellPath(mapping, path)).toBeUndefined();
		}
	});

	it("rejects shells that are not MSYS or Cygwin", () => {
		const wsl = ["Linux", "C:\\ on /mnt/c type 9p (rw,noatime)", ""].join("\n");
		expect(parseShellPathMapping(wsl)).toBeUndefined();
		expect(parseShellPathMapping("")).toBeUndefined();
	});
});

describe("resolveToCwd with the bash tool's shell", () => {
	it.skipIf(process.platform === "win32")("keeps POSIX absolute paths as they are off Windows", () => {
		expect(resolveToCwd("/tmp/x", "/work", { shellPath: undefined })).toBe(resolve("/tmp/x"));
		expect(getShellPathMapping(undefined)).toBeUndefined();
	});

	it("keeps Windows, relative, and home paths on Node's rules", () => {
		const cwd = join(tmpdir(), "volt-shell-paths-cwd");
		const absolute = resolve(tmpdir(), "x.txt");
		expect(resolveToCwd(absolute, cwd, { shellPath: undefined })).toBe(absolute);
		expect(resolveToCwd("a/b.txt", cwd, { shellPath: undefined })).toBe(resolve(cwd, "a/b.txt"));
		expect(resolveToCwd("~/x", cwd, { shellPath: undefined })).toBe(resolveToCwd("~/x", cwd));
	});
});

const gitBash = process.platform === "win32" ? getShellPathMapping(undefined) : undefined;

describe.skipIf(gitBash === undefined)("file tools on Windows with an MSYS shell", () => {
	let directory: string | undefined;

	afterEach(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
		directory = undefined;
	});

	function bash(command: string): string {
		const { shell, args } = getShellConfig();
		const result = spawnSync(shell, [...args, command], { encoding: "utf-8" });
		if (result.status !== 0) throw new Error(`bash failed: ${result.stderr}`);
		return result.stdout;
	}

	it("writes /tmp paths where bash reads them", async () => {
		const name = `volt-shell-paths-${process.pid}-${Date.now()}.txt`;
		const write = createWriteTool(join(tmpdir(), "unused-cwd"), {});
		await write.execute("call-1", { path: `/tmp/${name}`, content: "from write" });
		try {
			expect(bash(`cat /tmp/${name}`)).toBe("from write");
		} finally {
			bash(`rm -f /tmp/${name}`);
		}
	});

	it("resolves /<drive>/ paths to the drive", () => {
		directory = mkdtempSync(join(tmpdir(), "volt-shell-paths-"));
		writeFileSync(join(directory, "probe.txt"), "probe");
		// `C:\Users\...\probe.txt` as `/c/Users/.../probe.txt`, the form bash prints for `pwd`.
		const drivePath = `/${directory[0].toLowerCase()}${directory.slice(2).replace(/\\/g, "/")}/probe.txt`;
		const resolved = resolveReadPath(drivePath, "C:\\unused", { shellPath: undefined });
		expect(readFileSync(resolved, "utf-8")).toBe("probe");
		expect(bash(`cat '${drivePath}'`)).toBe("probe");
	});
});
