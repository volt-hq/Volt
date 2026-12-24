import type * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExtensionPermissionStore } from "../../../src/core/extensions/permissions.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";

const { overtaken, mockLstat } = vi.hoisted(() => {
	/** The file whose next lstat a writer overtakes: `write` runs, and the stat is of the file it replaced. */
	const overtaken = { path: undefined as string | undefined, write: () => {} };
	const mockLstat = async (importOriginal: <T>() => Promise<T>) => {
		const actual = await importOriginal<typeof fs>();
		return {
			...actual,
			lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
				const stat = actual.lstatSync(...args);
				if (stat && args[0] === overtaken.path) {
					overtaken.path = undefined;
					overtaken.write();
					stat.nlink = 0;
				}
				return stat;
			}) as typeof actual.lstatSync,
		};
	};
	return { overtaken, mockLstat };
});
vi.mock("node:fs", mockLstat);

let root: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-1277-"));
	agentDir = join(root, "agent");
});

afterEach(() => {
	overtaken.path = undefined;
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe("project trust while another process holds the lock on trust.json", () => {
	let projectDir: string;
	let trustPath: string;
	let store: ProjectTrustStore;

	beforeEach(() => {
		projectDir = join(root, "project");
		mkdirSync(projectDir);
		trustPath = join(agentDir, "trust.json");
		store = new ProjectTrustStore(agentDir);
	});

	it("reads the saved decision under a held lock", () => {
		store.set(projectDir, true);
		mkdirSync(`${trustPath}.lock`);
		const lockSync = vi.spyOn(lockfile, "lockSync");

		expect(store.get(projectDir)).toBe(true);
		expect(store.getEntry(projectDir)).toEqual({ path: realpathSync.native(projectDir), decision: true });
		expect(lockSync).not.toHaveBeenCalled();
		expect(existsSync(`${trustPath}.lock`)).toBe(true);
	});

	it("reads the new decision when a writer replaces the file while it is being checked", () => {
		store.set(projectDir, true);
		overtaken.path = trustPath;
		overtaken.write = () => store.set(projectDir, false);

		expect(store.get(projectDir)).toBe(false);
		expect(overtaken.path).toBeUndefined();
	});

	it("reads a missing file as no decision and creates nothing", () => {
		expect(store.get(projectDir)).toBeNull();
		expect(store.getEntry(projectDir)).toBeNull();
		expect(existsSync(agentDir)).toBe(false);
	});

	it("fails a change under a lock that stays held, and leaves the file as it was", () => {
		store.set(projectDir, true);
		const saved = readFileSync(trustPath, "utf8");
		mkdirSync(`${trustPath}.lock`);

		expect(() => store.set(projectDir, false)).toThrow("Lock file is already being held");
		expect(readFileSync(trustPath, "utf8")).toBe(saved);
	});
});

describe("extension permissions while another process holds the lock on extension-permissions.json", () => {
	const first = { id: "sample", fingerprint: "npm:sample@1.0.0", permissions: ["exec"], version: "1.0.0" } as const;
	const second = { ...first, fingerprint: "npm:sample@2.0.0", version: "2.0.0" };
	let permissionsPath: string;
	let store: ExtensionPermissionStore;

	beforeEach(() => {
		permissionsPath = join(agentDir, "extension-permissions.json");
		store = new ExtensionPermissionStore(agentDir);
	});

	it("reads the saved acknowledgment under a held lock", () => {
		store.acknowledge(first);
		mkdirSync(`${permissionsPath}.lock`);
		const lockSync = vi.spyOn(lockfile, "lockSync");

		expect(store.get(first.id)).toMatchObject({ fingerprint: first.fingerprint, permissions: ["exec"] });
		expect([...store.all().keys()]).toEqual([first.id]);
		expect(store.isAcknowledged(first)).toBe(true);
		expect(lockSync).not.toHaveBeenCalled();
		expect(existsSync(`${permissionsPath}.lock`)).toBe(true);
	});

	it("reads the new acknowledgment when a writer replaces the file while it is being checked", () => {
		store.acknowledge(first);
		overtaken.path = permissionsPath;
		overtaken.write = () => store.acknowledge(second);

		expect(store.get(first.id)).toMatchObject({ fingerprint: second.fingerprint, version: second.version });
		expect(overtaken.path).toBeUndefined();
	});

	it("reads a missing file as no acknowledgments and creates nothing", () => {
		expect(store.get(first.id)).toBeUndefined();
		expect(store.all().size).toBe(0);
		expect(existsSync(agentDir)).toBe(false);
	});

	it("fails a change under a lock that stays held, and leaves the file as it was", () => {
		store.acknowledge(first);
		const saved = readFileSync(permissionsPath, "utf8");
		mkdirSync(`${permissionsPath}.lock`);

		expect(() => store.acknowledge(second)).toThrow("Lock file is already being held");
		expect(readFileSync(permissionsPath, "utf8")).toBe(saved);
	});
});
