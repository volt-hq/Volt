/**
 * What one turn over a long saved conversation allocates on the main thread's heap: a reopened session of 400 turns,
 * three `read` calls and an answer, so four requests, with no context handler and no turn policy. Run it before and
 * after a change, on one machine, from the repository root:
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs packages/coding-agent/benchmarks/turn-allocations.ts
 *
 * jiti runs every package from its source, so no `dist` has to be built, or can be stale.
 *
 * The heap sampler bills an allocation to the JavaScript function that made it, and `structuredClone` is native. It is
 * wrapped in a named function here, so the copies can be told apart. An inlined function is not on the sampled stack,
 * so inlining is turned off: here and not on the command line, whose V8 flags the session store's worker would refuse.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type HeapProfiler, Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import {
	type Context,
	createFauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type ToolCall,
	type Usage,
} from "@hansjm10/volt-ai";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SqliteConversationLog } from "../src/core/conversation-log/sqlite-conversation-log.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { seedLog } from "../test/utilities/seed-log.ts";

const SAVED_TURNS = 400;
const MESSAGE_CHARS = 2 * 1024;
const READS = 3;
const RUNS = 5;
const SAMPLING_INTERVAL_BYTES = 4 * 1024;
const SEEDED_AT = Date.UTC(2026, 0, 1);
/** Stated, so that the faux provider does not turn the whole history into text to estimate it. */
const USAGE: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const nativeStructuredClone = globalThis.structuredClone;
function sampledStructuredClone<T>(value: T, options?: Parameters<typeof structuredClone>[1]): T {
	return nativeStructuredClone(value, options);
}

interface Sample {
	readonly totalBytes: number;
	readonly cloneBytes: number;
	/** SHA-256 of what the four requests carried, without the times that differ from run to run. */
	readonly requests: string;
}

function text(label: string): string {
	return `${label} `.padEnd(MESSAGE_CHARS, "lorem ipsum ");
}

/** The bytes allocated under `node`, and the part of them under the wrapped `structuredClone`. */
function allocated(node: HeapProfiler.SamplingHeapProfileNode, inClone = false): { total: number; clone: number } {
	const cloning = inClone || node.callFrame.functionName === sampledStructuredClone.name;
	const sum = { total: node.selfSize, clone: cloning ? node.selfSize : 0 };
	for (const child of node.children) {
		const nested = allocated(child, cloning);
		sum.total += nested.total;
		sum.clone += nested.clone;
	}
	return sum;
}

/** Seed a session, reopen it, and sample the one turn it then runs. */
async function sampleTurn(root: string): Promise<Sample> {
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	const faux = createFauxProvider({
		api: "turn-allocations",
		models: [{ id: "turn-allocations", contextWindow: 100_000_000 }],
	});
	const model = faux.getModel();
	const requests: Message[][] = [];
	const answer = (content: string | ToolCall) => (context: Context) => {
		requests.push(context.messages);
		return fauxAssistantMessage(content, {
			stopReason: typeof content === "string" ? "stop" : "toolUse",
			usage: USAGE,
		});
	};
	faux.setResponses([
		...Array.from({ length: READS }, (_, index) =>
			answer(fauxToolCall("read", { path: "notes.txt" }, { id: `read-${index}` })),
		),
		answer("The notes are read."),
	]);

	const log = await SqliteConversationLog.create({ sessionDirectory: join(root, "sessions"), cwd });
	try {
		await seedLog(
			log,
			(seed) => {
				// A named session starts no request of its own for a name.
				seed.sessionName("Turn allocations");
				for (let turn = 0; turn < SAVED_TURNS; turn++) {
					seed.user(text(`Question ${turn}`)).assistant(text(`Answer ${turn}`));
				}
			},
			{ model, at: SEEDED_AT },
		);
	} finally {
		await log.close();
	}

	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, "faux-key");
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.client.registerProvider(faux);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models.map(({ id, name, api, reasoning, input, cost, contextWindow, maxTokens, baseUrl }) => ({
			id,
			name,
			api,
			reasoning,
			input,
			cost,
			contextWindow,
			maxTokens,
			baseUrl,
		})),
	});
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false },
		lsp: { enabled: false },
		scratch: { root: join(root, "scratch") },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		skipMissingPackages: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage,
		modelRegistry,
		model,
		thinkingLevel: "off",
		tools: ["read"],
		disableMcp: true,
		resourceLoader,
		settingsManager,
		sessionManager: await SessionManager.open(log.ref),
	});
	const inspector = new Session();
	inspector.connect();
	try {
		await inspector.post("HeapProfiler.startSampling", {
			samplingInterval: SAMPLING_INTERVAL_BYTES,
			includeObjectsCollectedByMinorGC: true,
			includeObjectsCollectedByMajorGC: true,
		});
		await session.prompt("Read the notes three times.");
		await session.waitForIdle();
		const { profile } = await inspector.post("HeapProfiler.stopSampling");

		const last = session.messages.at(-1);
		if (requests.length !== READS + 1 || last?.role !== "assistant" || last.stopReason !== "stop") {
			throw new Error(`The turn made ${requests.length} of ${READS + 1} requests`);
		}
		if (requests.some((messages) => messages.length <= SAVED_TURNS * 2)) {
			throw new Error("A request did not carry the saved turns");
		}
		const { total, clone } = allocated(profile.head);
		const digest = createHash("sha256").update(
			JSON.stringify(requests, (key, value) => (key === "timestamp" || key === "durationMs" ? undefined : value)),
		);
		return { totalBytes: total, cloneBytes: clone, requests: digest.digest("hex") };
	} finally {
		inspector.disconnect();
		session.dispose();
		await session.waitForClosed();
	}
}

function median(values: readonly number[]): number {
	return values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)]!;
}

const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

const root = mkdtempSync(join(tmpdir(), "volt-turn-allocations-"));
const previousAgentDir = process.env[ENV_AGENT_DIR];
process.env[ENV_AGENT_DIR] = join(root, "agent");
setFlagsFromString("--no-turbo-inlining");
setFlagsFromString("--no-maglev-inlining");
globalThis.structuredClone = sampledStructuredClone;
try {
	mkdirSync(join(root, "agent"));
	mkdirSync(join(root, "workspace"));
	writeFileSync(join(root, "workspace", "notes.txt"), "Nothing of note.\n");

	console.log(
		`node ${process.version}, ${process.platform}-${process.arch}: ${READS + 1} requests over ${SAVED_TURNS} saved turns`,
	);
	await sampleTurn(root);
	const samples: Sample[] = [];
	for (let run = 1; run <= RUNS; run++) {
		const sample = await sampleTurn(root);
		samples.push(sample);
		console.log(`run ${run}: ${mib(sample.totalBytes)} allocated, ${mib(sample.cloneBytes)} under structuredClone`);
	}
	if (samples.some((sample) => sample.cloneBytes === 0)) {
		throw new Error("No allocation was billed to structuredClone");
	}
	if (new Set(samples.map((sample) => sample.requests)).size !== 1) {
		throw new Error("The runs did not send the same requests");
	}
	console.log(
		`median: ${mib(median(samples.map((sample) => sample.totalBytes)))} allocated, ${mib(median(samples.map((sample) => sample.cloneBytes)))} under structuredClone`,
	);
	console.log(`requests: sha256 ${samples[0]!.requests}`);
} finally {
	globalThis.structuredClone = nativeStructuredClone;
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
}
