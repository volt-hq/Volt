import type * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";

/** The file whose next lstat reports the link count of one that a writer has just replaced. */
const replaced = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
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
});

const stored = { anthropic: { type: "api_key", key: "sk-stored" } } as const;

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
		const refuse = (): never => {
			throw Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED" });
		};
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
