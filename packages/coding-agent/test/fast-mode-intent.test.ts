import type { Api, Model } from "@hansjm10/volt-ai";
import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import {
	type IntentContext,
	intentRegistry,
	intentStateOf,
	LOCAL_INTENT_PROFILE,
} from "../src/core/protocol/intents/index.ts";
import { describeFastModeChange } from "../src/core/protocol/intents/state.ts";
import { createIrohRemoteRpcGrant } from "../src/core/remote/iroh/access-grant.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const UNSUPPORTED = { code: "unavailable", message: "Fast mode is not supported for the current provider and model" };

function model(): Model<Api> {
	return {
		id: "gpt-5.4",
		name: "Reasoning",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

/** A session with a Fast mode toggle; `fastModeEnabled` reads the live value. */
function fastModeSession(options: { model: Model<Api>; enabled: boolean }) {
	let fastModeEnabled = options.enabled;
	const setFastModeEnabled = vi.fn(async (enabled: boolean) => {
		fastModeEnabled = enabled;
	});
	const session = {
		isStreaming: false,
		isCompacting: false,
		model: options.model,
		thinkingLevel: "high" as const,
		get fastModeEnabled() {
			return fastModeEnabled;
		},
		setFastModeEnabled,
		sessionManager: { getOrdinal: () => 0 },
		settingsManager: SettingsManager.inMemory(),
	};
	const context: IntentContext = {
		target: { session, conversation: {}, host: {}, client: {} } as unknown as IntentContext["target"],
		services: {},
		profile: LOCAL_INTENT_PROFILE,
	};
	const descriptor = () =>
		intentRegistry.descriptor(intentRegistry.resolve("set_fast_mode")!, {
			state: intentStateOf(session as unknown as AgentSession),
			services: {},
			profile: LOCAL_INTENT_PROFILE,
		});
	const invoke = async (enabled: boolean) =>
		(await intentRegistry.invoke(context, "set_fast_mode", { enabled })).outcome;
	return { session, setFastModeEnabled, descriptor, invoke, context };
}

describe("Fast mode intent", () => {
	it("delegates each toggle without changing thinking", async () => {
		const { session, setFastModeEnabled, descriptor, invoke } = fastModeSession({ model: model(), enabled: false });

		await expect(invoke(true)).resolves.toEqual({ requested: true, wasEnabled: false, enabled: true });
		expect(descriptor().state).toEqual({ type: "boolean", value: true, label: "Fast mode enabled" });
		await expect(invoke(false)).resolves.toEqual({ requested: false, wasEnabled: true, enabled: false });
		expect(descriptor().state).toEqual({ type: "boolean", value: false, label: "Fast mode disabled" });
		expect(setFastModeEnabled.mock.calls).toEqual([[true], [false]]);
		expect(session.thinkingLevel).toBe("high");
	});

	it("keeps local RPC and remote Fast changes out of the host defaults", async () => {
		const { session, invoke, context } = fastModeSession({ model: model(), enabled: false });
		await invoke(true);
		expect(session.settingsManager.getGlobalSettings()).not.toHaveProperty("defaultFastMode");
		await intentRegistry.invoke(
			{ ...context, profile: { name: "remote", grant: createIrohRemoteRpcGrant(["conversation.control.v1"]) } },
			"set_fast_mode",
			{ enabled: false },
		);
		expect(session.fastModeEnabled).toBe(false);
		expect(session.settingsManager.getGlobalSettings()).not.toHaveProperty("defaultFastMode");
	});

	it("does not save the interactive default if the session change fails", async () => {
		const { session, setFastModeEnabled, context } = fastModeSession({ model: model(), enabled: false });
		setFastModeEnabled.mockRejectedValueOnce(new Error("commit failed"));
		await expect(
			intentRegistry.invoke({ ...context, inputSource: "interactive" }, "set_fast_mode", { enabled: true }),
		).rejects.toThrow("commit failed");
		expect(session.settingsManager.getGlobalSettings()).not.toHaveProperty("defaultFastMode");
	});

	it.each([
		{ enabled: true, failure: "load" },
		{ enabled: true, failure: "write" },
		{ enabled: false, failure: "write" },
	])(
		"reports the committed Fast state and cost when saving fails ($enabled, $failure)",
		async ({ enabled, failure }) => {
			const { session, context } = fastModeSession({ model: model(), enabled: !enabled });
			session.settingsManager = SettingsManager.fromStorage({
				readCurrent(scope) {
					if (scope === "global" && failure === "load") throw new Error("settings unavailable");
					return undefined;
				},
				withLock(scope, update) {
					if (scope === "global" && update(undefined) !== undefined) throw new Error("settings unavailable");
				},
			});
			const reason =
				failure === "load"
					? "Host global settings could not be loaded; repair them and reload"
					: "settings unavailable";
			const status = enabled ? "Fast mode is on here. Priority processing may cost more." : "Fast mode is off here.";
			await expect(
				intentRegistry.invoke({ ...context, inputSource: "interactive" }, "set_fast_mode", { enabled }),
			).rejects.toThrow(new Error(`${status} Could not save the default: ${reason}`));
			expect(session.fastModeEnabled).toBe(enabled);
			expect(session.settingsManager.getGlobalSettings()).not.toHaveProperty("defaultFastMode");
		},
	);

	it("keeps an enabled Fast toggle available after switching to an unsupported model", async () => {
		const { setFastModeEnabled, descriptor, invoke } = fastModeSession({
			model: { ...model(), provider: "anthropic", api: "anthropic-messages" } as Model<Api>,
			enabled: true,
		});

		expect(descriptor()).toMatchObject({
			enabled: true,
			state: { type: "boolean", value: true, label: "Fast mode enabled" },
		});
		expect(descriptor()).not.toHaveProperty("reason");
		const unchanged = await invoke(true);
		expect(unchanged).toEqual({ requested: true, wasEnabled: true, enabled: true });
		expect(describeFastModeChange(unchanged)).toContain(
			"Fast mode already enabled. Priority processing may cost more.",
		);
		await expect(invoke(false)).resolves.toEqual({ requested: false, wasEnabled: true, enabled: false });
		expect(descriptor().state).toEqual({ type: "boolean", value: false, label: "Fast mode disabled" });
		expect(setFastModeEnabled.mock.calls).toEqual([[true], [false]]);
		await expect(invoke(true)).rejects.toMatchObject(UNSUPPORTED);
	});

	it.each([
		{ provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", id: "claude" },
		{ provider: "openai", api: "openai-responses", baseUrl: "https://gateway.example/v1", id: "gpt-5.4" },
		{ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", id: "gpt-5.4-pro" },
	])("disables Fast for unsupported model $provider/$id at $baseUrl", async (override) => {
		const { descriptor, invoke } = fastModeSession({
			model: { ...model(), ...override } as Model<Api>,
			enabled: false,
		});

		expect(descriptor()).toMatchObject({ enabled: false, reason: UNSUPPORTED.message });
		await expect(invoke(true)).rejects.toMatchObject(UNSUPPORTED);
	});
});
