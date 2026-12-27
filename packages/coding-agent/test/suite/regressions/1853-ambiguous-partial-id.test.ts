/**
 * #1853: a partial ID given to `--session` or `--fork` that fits several
 * conversations names them and opens none, instead of taking the latest one.
 */
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { resolveTuiStartupTarget } from "../../../src/cli/tui-startup.ts";
import { resolveSessionArgument } from "../../../src/core/session-lookup.ts";
import {
	getDefaultSessionDirPath,
	type NewSessionOptions,
	SessionManager,
	type SessionReference,
} from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createCliDirs, runCli } from "../../cli-process.ts";
import { type SeedLogBuild, seedSession } from "../../utilities/seed-log.ts";

const CLI_TIMEOUT_MS = 60_000;
const START = Date.parse("2026-08-31T12:00:00.000Z");
const MINUTE = 60_000;

const PREFIX = "01a2b442";
const OLDER = `${PREFIX}-9822-7d2c-b24c-462aabe5ec71`;
const NEWER = `${PREFIX}-c320-71d8-a6bd-744530985806`;
/** What Volt says when `PREFIX` fits the two conversations of {@link storePair}. */
const FITS_PAIR = [
	`'${PREFIX}' fits 2 sessions. Give more of the ID:`,
	`  ${NEWER}  second`,
	`  ${OLDER}  first question`,
].join("\n");

/** An empty default store, the project Volt runs in, and another folder. */
function setup() {
	const dirs = createCliDirs();
	const other = join(dirs.root, "other");
	mkdirSync(other);
	return {
		dirs,
		store: getDefaultSessionDirPath(dirs.agentDir),
		project: dirs.projectDir,
		other: realpathSync.native(other),
	};
}

/** A closed conversation of `cwd` whose first entry was written `minute` minutes in. */
async function storedSession(
	cwd: string,
	store: string,
	minute: number,
	build: SeedLogBuild,
	options: NewSessionOptions,
): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, store, options);
	await seedSession(manager, build, { at: START + minute * MINUTE });
	await manager.closePersistence();
	return manager.getSessionRef()!;
}

/** Two conversations of `cwd` that `PREFIX` fits: the older has only its first message, the newer a name. */
async function storePair(cwd: string, store: string) {
	return {
		older: await storedSession(cwd, store, 0, (seed) => seed.user("first\n\u001b[31mquestion\u001b[0m"), {
			id: OLDER,
		}),
		newer: await storedSession(cwd, store, 1, (seed) => seed.user("another question").sessionName("second"), {
			id: NEWER,
		}),
	};
}

describe("#1853 a partial ID that fits several conversations", () => {
	it("is refused with -p, --mode json and --mode rpc, and changes nothing", { timeout: CLI_TIMEOUT_MS }, async () => {
		const { dirs, store, project } = setup();
		await storePair(project, store);
		const stored = () => SessionManager.listAll(store, undefined, { includeMessageFreeDurable: true });
		const before = await stored();
		const commands = [
			["-p", "--session", PREFIX, "three"],
			["-p", "--fork", PREFIX, "three"],
			["--mode", "json", "--session", PREFIX, "three"],
			["--mode", "rpc", "--session", PREFIX],
		];

		const results = await Promise.all(
			commands.map(async (args) => {
				const { code, stdout, stderr } = await runCli(args, { dirs, captureStdout: true });
				return { args, code, stdout, stderr: stripVTControlCharacters(stderr) };
			}),
		);

		expect(results).toEqual(commands.map((args) => ({ args, code: 1, stdout: "", stderr: `Error: ${FITS_PAIR}\n` })));
		expect(before.map((session) => session.id)).toEqual([NEWER, OLDER]);
		expect(await stored()).toEqual(before);
	});

	it.each(["--session", "--fork"])("is refused with %s in interactive Volt", async (option) => {
		const { dirs, store, project } = setup();
		await storePair(project, store);

		await expect(
			resolveTuiStartupTarget(parseArgs([option, PREFIX]), {
				cwd: project,
				sessionDir: store,
				newSessionDir: undefined,
				agentDir: dirs.agentDir,
				settingsManager: SettingsManager.inMemory(),
				confirm: async () => false,
			}),
		).rejects.toThrow(new Error(FITS_PAIR));
	});

	it("opens the one that more of the ID fits", async () => {
		const { store, project } = setup();
		const { older } = await storePair(project, store);

		expect(await resolveSessionArgument(OLDER.slice(0, 10), project, store)).toEqual({ type: "local", ref: older });
	});

	it("opens the only one of this folder, also when newer ones of another folder fit", async () => {
		const { store, project, other } = setup();
		const own = await storedSession(project, store, 0, (seed) => seed.user("my own question"), {
			id: `${PREFIX}-0000-7000-8000-000000000000`,
		});
		await storePair(other, store);

		expect(await resolveSessionArgument(PREFIX, project, store)).toEqual({ type: "local", ref: own });
	});

	it("names those of another folder when none of this folder fits", async () => {
		const { store, project, other } = setup();
		const { older } = await storePair(other, store);

		await expect(resolveSessionArgument(PREFIX, project, store)).rejects.toThrow(new Error(FITS_PAIR));
		expect(await resolveSessionArgument(OLDER.slice(0, 10), project, store)).toEqual({
			type: "global",
			ref: older,
			cwd: other,
		});
	});

	it("names the ten newest, marks a subagent's, and says how many more there are", async () => {
		const { store, project } = setup();
		const lines: string[] = [];
		for (let minute = 0; minute < 12; minute += 1) {
			const id = `${PREFIX}-0000-7000-8000-${String(minute).padStart(12, "0")}`;
			const subagent = minute === 5;
			await storedSession(project, store, minute, (seed) => seed.user(`question ${minute}`), {
				id,
				...(subagent ? { origin: "subagent" } : {}),
			});
			lines.unshift(`  ${id}  question ${minute}${subagent ? " (subagent)" : ""}`);
		}

		await expect(resolveSessionArgument(PREFIX, project, store)).rejects.toThrow(
			new Error(
				[`'${PREFIX}' fits 12 sessions. Give more of the ID:`, ...lines.slice(0, 10), "  and 2 more"].join("\n"),
			),
		);
	});
});
