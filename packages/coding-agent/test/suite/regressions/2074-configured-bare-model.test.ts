import { duplexPair } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionOptions, type SessionOptionArgs } from "../../../src/cli/agent-options.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { resolveCliModel } from "../../../src/core/model-resolver.ts";
import { createJsonlStreamRpcTransport } from "../../../src/core/protocol/transport/transport.ts";
import { serveLocalRelay } from "../../../src/daemon/worker/serve-local.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createHostHarness } from "../host-harness.ts";

describe("regression #2074: bare CLI model IDs shared by providers", () => {
	let harness: Harness;
	const id = "gpt-4o-mini";

	beforeEach(async () => {
		harness = await createHarness({ provider: "local", models: [{ id, contextWindow: 48000 }] });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.cleanup();
	});

	function session(args: SessionOptionArgs) {
		return buildSessionOptions(args, [], false, harness.session.modelRegistry, harness.settingsManager).options;
	}

	it("selects the sole configured exact ID in the full catalog without fetching a credential", () => {
		const modelRegistry = harness.session.modelRegistry;
		const read = vi.spyOn(harness.authStorage, "getApiKey");
		const result = resolveCliModel({ cliModel: id.toUpperCase(), modelRegistry });
		expect(result.model).toMatchObject({ provider: "local", id, contextWindow: 48000 });
		expect(session({ model: `${id}:high` })).toMatchObject({
			model: { provider: "local", id },
			thinkingLevel: "high",
		});
		expect(session({ model: `${id}:high`, thinking: "low" }).thinkingLevel).toBe("low");
		expect(read).not.toHaveBeenCalled();
	});

	it("selects a configured built-in provider in either catalog order ahead of fuzzy matches", () => {
		const registry = harness.session.modelRegistry;
		const local = harness.getModel();
		const builtin = registry.find("openai", id)!;
		const fuzzy = { ...local, id: `${id}-batch` };
		const catalog = vi.spyOn(registry, "getAll");
		vi.spyOn(registry, "hasConfiguredAuth").mockImplementation((model) => model === builtin || model === fuzzy);
		for (const entries of [
			[local, builtin, fuzzy],
			[builtin, local, fuzzy],
		]) {
			catalog.mockReturnValue(entries);
			expect(session({ model: id }).model).toBe(builtin);
			expect(session({ model: `${id.toUpperCase()}:high` }).model).toBe(builtin);
		}
	});

	it("keeps explicit providers and the original destination of a CLI key", () => {
		const registry = harness.session.modelRegistry;
		const local = harness.getModel();
		const other = { ...local, provider: "other" };
		vi.spyOn(registry, "getAll").mockReturnValue([other, local]);
		expect(session({ model: id, provider: "other" }).model).toBe(other);
		expect(session({ model: `other/${id}` }).model).toBe(other);
		expect(session({ model: id, apiKey: "test-override" }).model).toBe(other);
		expect(session({ model: `${id}:high`, apiKey: "test-override" }).model).toBe(other);
	});

	it("keeps literal colon IDs and existing fallback when the configured match is ambiguous or absent", () => {
		const registry = harness.session.modelRegistry;
		const local = harness.getModel();
		const other = { ...local, provider: "other" };
		const literal = { ...other, id: `${id}:high` };
		const catalog = vi.spyOn(registry, "getAll").mockReturnValue([other, local, literal]);
		const options = session({ model: literal.id });
		expect(options.model).toBe(literal);
		expect(options.thinkingLevel).toBeUndefined();
		catalog.mockReturnValue([other, local]);
		const configured = vi.spyOn(registry, "hasConfiguredAuth");
		for (const value of [true, false]) {
			configured.mockReturnValue(value);
			expect(session({ model: id }).model).toBe(other);
			expect(session({ model: `${id}:high` }).model).toBe(other);
		}
	});
});

it.each([true, false])("reapplies the worker's CLI key policy on attach (key present: %s)", async (hasCliApiKey) => {
	const harness = await createHostHarness({ models: [{ id: "shared", reasoning: false }] });
	const [stream, peer] = duplexPair();
	const client = new ProtocolClient({ followMoves: "reconnect" });
	try {
		const conversation = await harness.openStartup();
		const { session } = conversation;
		const local = harness.faux.getModel();
		const other = { ...local, provider: "other" };
		vi.spyOn(session.modelRegistry, "getAll").mockReturnValue([other, local]);
		vi.spyOn(session.modelRegistry, "hasConfiguredAuth").mockImplementation((model) => model === local);
		const setModel = vi.spyOn(session, "setModel").mockResolvedValue(undefined);
		void serveLocalRelay({
			host: harness.host,
			conversation,
			hasCliApiKey,
			relay: {
				preamble: {
					type: "relay_preamble",
					kind: "local",
					relayId: "rl-1",
					sessionId: conversation.id,
					clientKey: "terminal",
					apply: { model: "shared:high" },
				},
				stream,
				finished: () => {},
			},
			redirect: {},
		});
		await client.connect(createJsonlStreamRpcTransport({ input: peer, output: peer, closeOutput: true }));
		expect(setModel).toHaveBeenCalledWith(hasCliApiKey ? other : local, { persistDefault: false });
	} finally {
		await client.stop();
		stream.destroy();
		peer.destroy();
		vi.restoreAllMocks();
		await harness.cleanup();
	}
});
