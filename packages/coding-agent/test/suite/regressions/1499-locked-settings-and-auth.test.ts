import type * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { SettingsManager, type SettingsScope } from "../../../src/core/settings-manager.ts";

const { replaced, mockLstat } = vi.hoisted(() => {
	/** The file whose next lstat reports the link count of one that a writer has just replaced. */
	const replaced = { path: undefined as string | undefined };
	const mockLstat = async (importOriginal: <T>() => Promise<T>) => {
		const actual = await importOriginal<typeof fs>();
		return {
			...actual,
			lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
				const stat = actual.lstatSync(...args);
				if (stat && args[0] === replaced.path) {
					replaced.path = undefined;
					stat.nlink = 0;
				}
				return stat;
			}) as typeof actual.lstatSync,
		};
	};
	return { replaced, mockLstat };
});
// The global settings and sign-ins are checked through `node:fs`, the project settings through `fs`.
vi.mock("node:fs", mockLstat);
vi.mock("fs", mockLstat);

const stored = { anthropic: { type: "api_key", key: "sk-stored" } } as const;
const storedSettings = {
	global: { theme: "dark", steeringMode: "all" },
	project: { theme: "light" },
} as const;

let agentDir: string;
let authPath: string;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "volt-1499-"));
	authPath = join(agentDir, "auth.json");
	writeFileSync(authPath, JSON.stringify(stored), { mode: 0o600 });
});

afterEach(() => {
	replaced.path = undefined;
	vi.restoreAllMocks();
	rmSync(agentDir, { recursive: true, force: true });
});

function errorMessages(storage: AuthStorage): string[] {
	return storage.drainErrors().map((error) => error.message);
}

/** One attempt to lock a file whose lock another process holds. */
function refuse(): never {
	throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" });
}

describe("sign-ins while another process holds the lock on auth.json", () => {
	it("reads the stored sign-ins under a held lock", () => {
		mkdirSync(`${authPath}.lock`);

		const storage = AuthStorage.create(authPath);

		expect(errorMessages(storage)).toEqual([]);
		expect(storage.get("anthropic")).toEqual(stored.anthropic);
		expect(existsSync(`${authPath}.lock`)).toBe(true);
	});

	it("fails a change under a lock that stays held, and leaves the file as it was", () => {
		const storage = AuthStorage.create(authPath);
		mkdirSync(`${authPath}.lock`);

		storage.set("openai", { type: "api_key", key: "sk-new" });

		expect(errorMessages(storage)).toEqual(["Lock file is already being held"]);
		expect(readFileSync(authPath, "utf8")).toBe(JSON.stringify(stored));
	});

	it("saves a change once the lock is free", () => {
		const storage = AuthStorage.create(authPath);
		const lockSync = vi.spyOn(lockfile, "lockSync").mockImplementationOnce(refuse).mockImplementationOnce(refuse);

		storage.set("openai", { type: "api_key", key: "sk-new" });

		expect(lockSync).toHaveBeenCalledTimes(3);
		expect(errorMessages(storage)).toEqual([]);
		expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
			...stored,
			openai: { type: "api_key", key: "sk-new" },
		});
	});

	it("reads a file that a writer replaces while it is being checked", () => {
		replaced.path = authPath;

		const storage = AuthStorage.create(authPath);

		expect(replaced.path).toBeUndefined();
		expect(errorMessages(storage)).toEqual([]);
		expect(storage.get("anthropic")).toEqual(stored.anthropic);
	});
});

describe("settings while another process holds the lock on settings.json", () => {
	let projectDir: string;
	let paths: Record<SettingsScope, string>;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "volt-1499-project-"));
		mkdirSync(join(projectDir, ".volt"));
		paths = { global: join(agentDir, "settings.json"), project: join(projectDir, ".volt", "settings.json") };
		writeFileSync(paths.global, JSON.stringify(storedSettings.global), { mode: 0o600 });
		writeFileSync(paths.project, JSON.stringify(storedSettings.project));
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
	});

	it("reads the global and the project settings under held locks", () => {
		mkdirSync(`${paths.global}.lock`);
		mkdirSync(`${paths.project}.lock`);

		const manager = SettingsManager.create(projectDir, agentDir);

		expect(manager.drainErrors()).toEqual([]);
		expect(manager.getGlobalSettings()).toEqual(storedSettings.global);
		expect(manager.getProjectSettings()).toEqual(storedSettings.project);
		expect(existsSync(`${paths.global}.lock`)).toBe(true);
		expect(existsSync(`${paths.project}.lock`)).toBe(true);
	});

	it("fails a change under a lock that stays held, and leaves the file as it was", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		mkdirSync(`${paths.global}.lock`);

		manager.setTheme("light");

		await expect(manager.flush()).rejects.toThrow("Lock file is already being held");
		expect(readFileSync(paths.global, "utf8")).toBe(JSON.stringify(storedSettings.global));
	});

	it("saves a change once the lock is free", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		const lockSync = vi.spyOn(lockfile, "lockSync").mockImplementationOnce(refuse).mockImplementationOnce(refuse);

		manager.setTheme("light");
		await manager.flush();

		expect(lockSync).toHaveBeenCalledTimes(3);
		expect(JSON.parse(readFileSync(paths.global, "utf8"))).toEqual({ ...storedSettings.global, theme: "light" });
	});

	it.each(["global", "project"] as const)(
		"reads a %s file that a writer replaces while it is being checked",
		(scope) => {
			replaced.path = paths[scope];

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(replaced.path).toBeUndefined();
			expect(manager.drainErrors()).toEqual([]);
			expect(manager.getGlobalSettings()).toEqual(storedSettings.global);
			expect(manager.getProjectSettings()).toEqual(storedSettings.project);
		},
	);
});
