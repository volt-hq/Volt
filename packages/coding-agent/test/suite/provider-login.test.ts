/**
 * Provider sign-in on the host over loopback (`auth.providers`, `auth.login`,
 * `auth.logout`): an API key is asked as a secret input, and a subscription
 * login shows its sign-in as a `provider_auth` request, both of the invoking
 * client only; no other client sees or answers them, no frame carries the
 * key, and the models and providers catalogs follow. Test providers only.
 */

import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@hansjm10/volt-ai";
import type { HostFrame, HostRequest } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCloudflareBaseUrl } from "../../../ai/src/providers/cloudflare.ts";
import { createLoopbackClient, type LoopbackClient, ProtocolRejectedError } from "../../src/client/protocol-client.ts";
import {
	type AuthCredential,
	AuthStorage,
	type AuthStorageData,
	FileAuthStorageBackend,
} from "../../src/core/auth-storage.ts";
import type { ExtensionAPI } from "../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../src/core/host/hosted-conversation.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import { createHostHarness, type HostHarness, type HostHarnessOptions } from "./host-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const SECRET = "sk-test-not-a-real-key";

function testModels(id: string) {
	return [
		{
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8_192,
			maxTokens: 1_024,
		},
	];
}

interface Setup {
	harness: HostHarness;
	conversation: HostedConversation;
	invoker: LoopbackClient;
	other: LoopbackClient;
	frames: HostFrame[];
	/** The subscription login the test provider runs. */
	setLogin(login: (callbacks: OAuthLoginCallbacks) => Promise<OAuthCredentials>): void;
}

async function setup(options: Pick<HostHarnessOptions, "createAuthStorage"> = {}): Promise<Setup> {
	let login: (callbacks: OAuthLoginCallbacks) => Promise<OAuthCredentials> = () =>
		Promise.reject(new Error("No login set"));
	const harness = await createHostHarness({
		...options,
		extension: (volt: ExtensionAPI) => {
			// A key provider the host has no credentials for.
			volt.registerProvider("test-keyed", {
				baseUrl: "https://keyed.invalid",
				apiKey: "$VOLT_TEST_UNSET_KEYED_API_KEY",
				api: "openai-completions",
				models: testModels("keyed-1"),
			});
			volt.registerProvider("test-sub", {
				baseUrl: "https://sub.invalid",
				api: "openai-completions",
				oauth: {
					name: "Test Subscription",
					login: (callbacks) => login(callbacks),
					refreshToken: async (credentials) => credentials,
					getApiKey: (credentials) => credentials.access,
				},
				models: testModels("sub-1"),
			});
		},
	});
	cleanups.push(() => harness.cleanup());
	const conversation = await harness.openStartup();
	const frames: HostFrame[] = [];
	const accepts = ["input", "select", "provider_auth"] as const;
	const invoker = await createLoopbackClient(harness.host, conversation, {
		hostRequests: accepts,
		onFrame: (frame) => frames.push(frame),
	});
	const other = await createLoopbackClient(harness.host, conversation, {
		anchor: false,
		hostRequests: accepts,
		onFrame: (frame) => frames.push(frame),
	});
	cleanups.push(async () => {
		await other.stop();
		await invoker.stop();
	});
	return {
		harness,
		conversation,
		invoker,
		other,
		frames,
		setLogin: (next) => {
			login = next;
		},
	};
}

async function fileSetup(auth: AuthStorageData | string, models?: string) {
	let backend!: FileAuthStorageBackend;
	const test = await setup({
		createAuthStorage(dir) {
			const path = join(dir, "auth.json");
			writeFileSync(path, typeof auth === "string" ? auth : JSON.stringify(auth));
			if (models) writeFileSync(join(dir, "models.json"), models);
			backend = new FileAuthStorageBackend(path);
			return AuthStorage.fromStorage(backend);
		},
	});
	return {
		...test,
		backend,
		authPath: join(test.harness.tempDir, "auth.json"),
		modelsPath: join(test.harness.tempDir, "models.json"),
		registry: test.conversation.session.modelRegistry,
	};
}

/** The host requests a client holds, oldest first. */
function requests(client: LoopbackClient): Array<{ requestId: string; request: HostRequest }> {
	return [...client.live.values.values()].flatMap((value) =>
		value.kind === "host_request" ? [{ requestId: value.requestId, request: value.request }] : [],
	);
}

/** Wait until `client` holds a host request of `kind`. */
async function nextRequest(
	client: LoopbackClient,
	kind: HostRequest["kind"],
): Promise<{ requestId: string; request: HostRequest }> {
	let found: { requestId: string; request: HostRequest } | undefined;
	await vi.waitFor(() => {
		found = requests(client).find((entry) => entry.request.kind === kind);
		expect(found).toBeDefined();
	});
	return found!;
}

async function rejection(promise: Promise<unknown>): Promise<ProtocolRejectedError["reason"]> {
	const error = await promise.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	if (!(error instanceof ProtocolRejectedError)) throw new Error(`Expected a rejection, got ${String(error)}`);
	return error.reason;
}

async function enterKey(invoker: LoopbackClient, provider: string, whilePrompted?: () => void) {
	const login = invoker.intent("auth.login", { provider, method: "api_key" });
	const { requestId, request } = await nextRequest(invoker, "input");
	expect(request).toMatchObject({ secret: true });
	whilePrompted?.();
	invoker.answer(requestId, { value: SECRET });
	return login;
}

const tokens = { access: "marker-access", refresh: "marker-refresh", expires: Date.now() + 3_600_000 };
const storedKey = { type: "api_key", key: "$OLD", env: { OLD: "marker-old", SETTING: "marker-setting" } } as const;

describe("file-backed provider changes", () => {
	for (const [provider, endpoint] of [
		["cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic"],
		["cloudflare-workers-ai", "https://api.cloudflare.com/client/v4/accounts/account/ai/v1"],
	]) {
		it.each(["literal", "$CLOUDFLARE_API_KEY", "$" + "{CLOUDFLARE_API_KEY}"])(
			`rotates ${provider} from %s`,
			async (key) => {
				vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
				vi.stubEnv("CLOUDFLARE_GATEWAY_ID", undefined);
				vi.stubEnv("CLOUDFLARE_API_KEY", undefined);
				const env = {
					CLOUDFLARE_ACCOUNT_ID: "account",
					CLOUDFLARE_GATEWAY_ID: "gateway",
					CLOUDFLARE_API_KEY: "old",
					EXTRA: "kept",
				};
				const models = JSON.stringify({
					providers: { [provider]: { headers: { "X-Key": "$CLOUDFLARE_API_KEY" } } },
				});
				const { invoker, registry, authPath, modelsPath } = await fileSetup(
					{ [provider]: { type: "api_key", key, env } },
					models,
				);
				expect((await enterKey(invoker, provider)).result).toEqual({});
				const expected =
					key === "literal"
						? { type: "api_key", key: SECRET, env }
						: { type: "api_key", key, env: { ...env, CLOUDFLARE_API_KEY: SECRET } };
				expect(JSON.parse(readFileSync(authPath, "utf8"))).toStrictEqual({ [provider]: expected });
				for (const reader of [registry, ModelRegistry.create(AuthStorage.create(authPath), modelsPath)]) {
					expect(reader.authStorage.get(provider)).toStrictEqual(expected);
					const model = reader
						.getAll()
						.find(
							(m) =>
								m.provider === provider &&
								(provider === "cloudflare-workers-ai" || m.api === "anthropic-messages"),
						)!;
					const auth = await reader.getApiKeyAndHeaders(model);
					if (!auth.ok) throw new Error(auth.error);
					expect(auth.apiKey).toBe(SECRET);
					expect(auth.headers?.["X-Key"]).toBe(expected.env.CLOUDFLARE_API_KEY);
					expect(auth.env).toStrictEqual(expected.env);
					expect(resolveCloudflareBaseUrl(model, auth.env)).toBe(endpoint);
				}
			},
		);
	}

	it.each([{}, { key: null }])("fills in a missing Cloudflare key (%j) without dropping settings", async (entry) => {
		const provider = "cloudflare-ai-gateway";
		const env = { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "gateway" };
		const { invoker, registry, authPath } = await fileSetup(
			JSON.stringify({ [provider]: { type: "api_key", env, ...entry } }),
		);
		expect((await enterKey(invoker, provider)).type).toBe("accepted");
		const expected = { type: "api_key", key: SECRET, env };
		expect(registry.authStorage.get(provider)).toStrictEqual(expected);
		expect(AuthStorage.create(authPath).get(provider)).toStrictEqual(expected);
	});

	it.each<{ edit: string; before?: AuthCredential; latest?: AuthCredential }>([
		{
			edit: "adds env",
			before: { type: "api_key", key: "first" },
			latest: { type: "api_key", key: "second", env: { A: "added" } },
		},
		{ edit: "changes env", latest: { type: "api_key", key: "second", env: { A: "changed", B: "new" } } },
		{ edit: "empties env", latest: { type: "api_key", key: "second", env: {} } },
		{ edit: "removes env", latest: { type: "api_key", key: "second" } },
		{ edit: "changes reference", latest: { type: "api_key", key: "$NEW", env: { OLD: "kept", NEW: "changed" } } },
		{ edit: "uses interpolation", latest: { type: "api_key", key: "prefix-$OLD", env: { OLD: "kept" } } },
		{ edit: "deletes credential" },
		{ edit: "switches to OAuth", latest: { type: "oauth", ...tokens } },
	])("uses the locked entry when another writer $edit at the prompt", async ({ before = storedKey, latest }) => {
		const { invoker, registry, authPath } = await fileSetup({ openai: before });
		const other = { type: "api_key", key: "unrelated" } as const;
		await enterKey(invoker, "openai", () => {
			const writer = AuthStorage.create(authPath);
			if (latest) writer.set("openai", latest);
			else writer.remove("openai");
			writer.set("another", other);
		});
		const openai =
			latest?.type !== "api_key"
				? { type: "api_key", key: SECRET }
				: latest.key === "$NEW"
					? { ...latest, env: { OLD: "kept", NEW: SECRET } }
					: { ...latest, key: SECRET };
		const expected = { openai, another: other };
		expect(registry.authStorage.getAll()).toStrictEqual(expected);
		expect(AuthStorage.create(authPath).getAll()).toStrictEqual(expected);
	});

	it("reports the locked logout type and rejects an already removed credential", async () => {
		const { invoker, registry, authPath } = await fileSetup({ openai: storedKey, another: storedKey });
		const writer = AuthStorage.create(authPath);
		writer.set("openai", { type: "oauth", ...tokens });
		expect((await invoker.intent("auth.logout", { provider: "openai" })).result).toEqual({ removed: "oauth" });
		expect(registry.authStorage.getAll()).toEqual({ another: storedKey });
		writer.remove("another");
		expect(await rejection(invoker.intent("auth.logout", { provider: "another" }))).toMatchObject({
			code: "invalid_input",
		});
		expect(registry.authStorage.getAll()).toEqual({});
		expect(AuthStorage.create(authPath).getAll()).toEqual({});
	});

	it("rejects an unconfirmed logout but reflects a replacement that reached disk", async () => {
		const { invoker, backend, registry, authPath, frames } = await fileSetup({
			openai: storedKey,
			another: storedKey,
		});
		const withLock = backend.withLock.bind(backend);
		vi.spyOn(backend, "withLock").mockImplementationOnce((edit) => {
			// A parent directory sync can fail after the atomic rename.
			withLock(edit);
			throw new Error("marker-after-replacement");
		});

		const reason = await rejection(invoker.intent("auth.logout", { provider: "openai" }));
		expect(reason.code).toBe("failed");
		expect(registry.authStorage.getAll()).toStrictEqual({ another: storedKey });
		expect(AuthStorage.create(authPath).getAll()).toStrictEqual(registry.authStorage.getAll());
		expect(reason.message).toMatch(/could not confirm.*save.*auth\.json/i);
		expect(reason.message).toMatch(/check.*retry/i);
		expect(frames).not.toContainEqual({ type: "changed", catalog: "models" });
		expect(JSON.stringify([frames, reason, registry.authStorage.drainErrors().map(String)])).not.toContain("marker-");
	});

	it("retains a runtime override and falls back to unchanged models.json after logout", async () => {
		vi.stubEnv("OPENAI_API_KEY", undefined);
		const models = JSON.stringify({ providers: { openai: { apiKey: "fallback", headers: { "X-Test": "value" } } } });
		const { invoker, registry, modelsPath, authPath } = await fileSetup({}, models);
		registry.authStorage.setRuntimeApiKey("openai", "runtime");
		await enterKey(invoker, "openai");
		expect(await registry.getApiKeyForProvider("openai")).toBe("runtime");
		expect(await AuthStorage.create(authPath).getApiKey("openai")).toBe(SECRET);
		await invoker.intent("auth.logout", { provider: "openai" });
		expect(await registry.getApiKeyForProvider("openai")).toBe("runtime");
		registry.authStorage.removeRuntimeApiKey("openai");
		expect(await registry.getApiKeyForProvider("openai")).toBe("fallback");
		expect(readFileSync(modelsPath, "utf8")).toBe(models);
	});
});

describe.each(["api_key", "oauth", "logout"] as const)("%s persistence failures", (operation) => {
	it.each(["malformed at startup", "malformed after load", "read", "lock", "write"])(
		"rejects %s safely and accepts an explicit retry",
		async (failure) => {
			vi.stubEnv("OPENAI_API_KEY", undefined);
			const provider = operation === "oauth" ? "test-sub" : "openai";
			const initial = { [provider]: storedKey, another: storedKey };
			const incomplete = '{"openai":{"key":"marker-incomplete"';
			const malformed = '{"key":marker-excerpt}';
			const atStartup = failure === "malformed at startup";
			const { invoker, conversation, frames, registry, authPath, backend, setLogin } = await fileSetup(
				atStartup ? incomplete : initial,
			);
			setLogin(async () => tokens);
			vi.spyOn(conversation.session, "model", "get").mockReturnValue(undefined);
			const select = vi.spyOn(conversation.session, "setModel");
			const lock = `${authPath}.lock`;
			const backup = `${authPath}.saved`;
			if (failure === "malformed after load") writeFileSync(authPath, malformed);
			if (failure === "read") {
				renameSync(authPath, backup);
				mkdirSync(authPath);
			}
			if (failure === "lock") mkdirSync(lock);
			if (failure === "write") {
				const withLock = backend.withLock.bind(backend);
				vi.spyOn(backend, "withLock").mockImplementationOnce((edit) =>
					withLock((current) => {
						const { next } = edit(current);
						throw new Error(`marker-backend: ${next}`);
					}),
				);
			}
			const submit = () => {
				if (operation === "logout") return invoker.intent("auth.logout", { provider });
				if (operation === "oauth") return invoker.intent("auth.login", { provider, method: "oauth" });
				return enterKey(invoker, provider);
			};

			const reason = await rejection(submit());
			expect(reason.code).toBe("failed");
			expect(reason.message).toMatch(/save.*auth\.json/i);
			expect(reason.message).toMatch(failure.startsWith("malformed") ? /repair.*JSON/i : /retry|try again/i);
			expect(select).not.toHaveBeenCalled();
			expect(frames).not.toContainEqual({ type: "changed", catalog: "models" });
			expect(registry.authStorage.getAll()).toStrictEqual(atStartup ? {} : initial);
			const prior = atStartup
				? incomplete
				: failure === "malformed after load"
					? malformed
					: JSON.stringify(initial);
			expect(readFileSync(failure === "read" ? backup : authPath, "utf8")).toBe(prior);
			expect((await invoker.query("models")).models.some((m) => m.provider === provider)).toBe(!atStartup);
			if (failure === "lock") expect(AuthStorage.create(authPath).get(provider)).toEqual(storedKey);

			if (failure.startsWith("malformed")) writeFileSync(authPath, JSON.stringify(initial));
			if (failure === "read") {
				rmdirSync(authPath);
				renameSync(backup, authPath);
			}
			if (failure === "lock") rmdirSync(lock);
			const retry = await submit();
			expect(retry.type).toBe("accepted");
			if (operation === "api_key") {
				expect(retry.result).toMatchObject({ model: { provider } });
				expect(select).toHaveBeenCalledOnce();
			} else {
				expect(select).not.toHaveBeenCalled();
				if (operation === "logout") expect(retry.result).toEqual({ removed: "api_key" });
			}
			const credential =
				operation === "oauth"
					? { type: "oauth", ...tokens }
					: { ...storedKey, env: { ...storedKey.env, OLD: SECRET } };
			const expected =
				operation === "logout" ? { another: storedKey } : { another: storedKey, [provider]: credential };
			expect(registry.authStorage.getAll()).toStrictEqual(expected);
			expect(AuthStorage.create(authPath).getAll()).toStrictEqual(expected);
			expect(frames).toContainEqual({ type: "changed", catalog: "models" });
			const status = (await invoker.query("auth.providers")).providers.find((p) => p.id === provider);
			expect(status?.stored).toBe(operation === "logout" ? undefined : operation);
			expect((await invoker.query("models")).models.some((m) => m.provider === provider)).toBe(
				operation !== "logout",
			);
			const errors = registry.authStorage.drainErrors();
			expect(errors.length).toBeGreaterThan(0);
			for (const error of errors) expect(error.cause).toBeUndefined();
			const exposed = JSON.stringify([frames, reason, errors.map(String)]);
			expect(exposed).not.toContain(SECRET);
			expect(exposed).not.toContain("marker-");
		},
	);
});

describe("auth.login with an API key", () => {
	it("asks only the invoking client for the key, stores it, and never sends it in a frame", async () => {
		const { conversation, invoker, other, frames } = await setup();
		const registry = conversation.session.modelRegistry;
		const before = (await invoker.query("auth.providers")).providers.find((provider) => provider.id === "test-keyed");
		expect(before).toEqual({ id: "test-keyed", name: "test-keyed", oauth: false, apiKey: true, configured: false });
		expect((await invoker.query("models")).models.some((model) => model.provider === "test-keyed")).toBe(false);

		const login = invoker.intent("auth.login", { provider: "test-keyed", method: "api_key" });
		const { requestId, request } = await nextRequest(invoker, "input");
		expect(request).toMatchObject({ kind: "input", title: "API key for test-keyed", secret: true });
		expect(requests(other)).toEqual([]);
		// Another client cannot answer it.
		other.answer(requestId, { value: "not-the-invoker" });
		await other.caughtUp();
		expect(requests(invoker).map((entry) => entry.requestId)).toEqual([requestId]);

		invoker.answer(requestId, { value: `  ${SECRET}  ` });
		expect((await login).result).toEqual({});
		expect(registry.authStorage.get("test-keyed")).toEqual({ type: "api_key", key: SECRET });
		await vi.waitFor(() => expect(requests(invoker)).toEqual([]));

		const after = (await invoker.query("auth.providers")).providers.find((provider) => provider.id === "test-keyed");
		expect(after).toEqual({
			id: "test-keyed",
			name: "test-keyed",
			oauth: false,
			apiKey: true,
			configured: true,
			source: "stored",
			stored: "api_key",
		});
		expect((await invoker.query("models")).models).toContainEqual(
			expect.objectContaining({ provider: "test-keyed", id: "keyed-1", auth: "api_key" }),
		);
		expect(frames).toContainEqual({ type: "changed", catalog: "models" });
		expect(JSON.stringify(frames)).not.toContain(SECRET);

		expect((await invoker.intent("auth.logout", { provider: "test-keyed" })).result).toEqual({ removed: "api_key" });
		expect(registry.authStorage.get("test-keyed")).toBeUndefined();
		for (const provider of ["test-keyed", "constructor", "__proto__"]) {
			expect(await rejection(invoker.intent("auth.logout", { provider })), provider).toMatchObject({
				code: "invalid_input",
			});
		}
	});

	it("is cancelled by the client, and refused without a client that answers it or for a provider without keys", async () => {
		const { harness, conversation, invoker } = await setup();
		const login = invoker.intent("auth.login", { provider: "test-keyed", method: "api_key" });
		const { requestId } = await nextRequest(invoker, "input");
		invoker.answer(requestId, { cancelled: true });
		expect((await login).result).toEqual({ cancelled: true });
		expect(conversation.session.modelRegistry.authStorage.get("test-keyed")).toBeUndefined();

		expect(await rejection(invoker.intent("auth.login", { provider: "test-sub", method: "api_key" }))).toMatchObject({
			code: "invalid_input",
		});
		expect(await rejection(invoker.intent("auth.login", { provider: "nowhere", method: "api_key" }))).toMatchObject({
			code: "invalid_input",
		});
		const silent = await createLoopbackClient(harness.host, conversation, { anchor: false });
		cleanups.push(() => silent.stop());
		expect(await rejection(silent.intent("auth.login", { provider: "test-keyed", method: "api_key" }))).toMatchObject(
			{
				code: "unavailable",
			},
		);
	});
});

describe("auth.login with a subscription", () => {
	it("shows the sign-in page and the provider's prompt to the invoking client, then stores the login", async () => {
		const { conversation, invoker, other, setLogin } = await setup();
		setLogin(async (callbacks) => {
			callbacks.onAuth({ url: "https://sub.invalid/authorize", instructions: "Sign in to continue" });
			const code = await callbacks.onPrompt({ message: "Paste the authorization code" });
			return { refresh: "refresh", access: `access-${code}`, expires: Date.now() + 3_600_000 };
		});
		const login = invoker.intent("auth.login", { provider: "test-sub", method: "oauth" });
		const signIn = await nextRequest(invoker, "provider_auth");
		expect(signIn.request).toEqual({
			kind: "provider_auth",
			provider: "test-sub",
			flow: "browser",
			url: "https://sub.invalid/authorize",
			instructions: "Sign in to continue",
		});
		// A sign-in page completes on the host: a client can only cancel it.
		invoker.answer(signIn.requestId, { value: "not-a-manual-flow" });
		const prompt = await nextRequest(invoker, "input");
		expect(prompt.request).toMatchObject({ kind: "input", title: "Paste the authorization code" });
		expect(prompt.request).not.toHaveProperty("secret");
		expect(requests(other)).toEqual([]);

		invoker.answer(prompt.requestId, { value: "code-1" });
		expect((await login).result).toEqual({});
		expect(conversation.session.modelRegistry.authStorage.get("test-sub")).toMatchObject({
			type: "oauth",
			access: "access-code-1",
		});
		await vi.waitFor(() => expect(requests(invoker)).toEqual([]));
		expect((await invoker.query("models")).models).toContainEqual(
			expect.objectContaining({ provider: "test-sub", id: "sub-1", auth: "oauth" }),
		);
		const provider = (await invoker.query("auth.providers")).providers.find((entry) => entry.id === "test-sub");
		expect(provider).toMatchObject({ name: "Test Subscription", oauth: true, apiKey: false, stored: "oauth" });
	});

	it("cancels a device sign-in the client dismisses, and stores nothing the provider finishes later", async () => {
		const { conversation, invoker, setLogin } = await setup();
		const finished = Promise.withResolvers<void>();
		setLogin(
			(callbacks) =>
				new Promise((resolve) => {
					callbacks.onDeviceCode({ userCode: "ABCD-1234", verificationUri: "https://sub.invalid/device" });
					// A provider that ignores the cancellation and finishes anyway.
					callbacks.signal?.addEventListener(
						"abort",
						() => {
							resolve({ refresh: "late", access: "late", expires: Date.now() + 3_600_000 });
							finished.resolve();
						},
						{ once: true },
					);
				}),
		);
		const login = invoker.intent("auth.login", { provider: "test-sub", method: "oauth" });
		const signIn = await nextRequest(invoker, "provider_auth");
		expect(signIn.request).toEqual({
			kind: "provider_auth",
			provider: "test-sub",
			flow: "device",
			url: "https://sub.invalid/device",
			userCode: "ABCD-1234",
		});
		invoker.answer(signIn.requestId, { cancelled: true });
		expect((await login).result).toEqual({ cancelled: true });
		await finished.promise;
		expect(conversation.session.modelRegistry.authStorage.get("test-sub")).toBeUndefined();
		await vi.waitFor(() => expect(requests(invoker)).toEqual([]));
	});

	it("cancels a sign-in whose client leaves, and refuses a sign-in page that is not a web address", async () => {
		const { harness, conversation, setLogin } = await setup();
		const leaving = await createLoopbackClient(harness.host, conversation, {
			anchor: false,
			hostRequests: ["provider_auth"],
		});
		const ended = Promise.withResolvers<void>();
		setLogin(
			(callbacks) =>
				new Promise((_resolve, reject) => {
					callbacks.onAuth({ url: "https://sub.invalid/authorize" });
					callbacks.signal?.addEventListener(
						"abort",
						() => {
							ended.resolve();
							reject(new Error("Login cancelled"));
						},
						{ once: true },
					);
				}),
		);
		const login = leaving.intent("auth.login", { provider: "test-sub", method: "oauth" });
		void login.catch(() => undefined);
		await nextRequest(leaving, "provider_auth");
		await leaving.stop();
		// Nobody can finish the sign-in: it ends at once instead of waiting for its timeout.
		await ended.promise;
		expect(conversation.liveState.pendingRequests()).toEqual([]);

		const { invoker, setLogin: setOther } = await setup();
		setOther(async (callbacks) => {
			callbacks.onAuth({ url: "file:///etc/passwd" });
			return { refresh: "r", access: "a", expires: Date.now() + 3_600_000 };
		});
		expect(await rejection(invoker.intent("auth.login", { provider: "test-sub", method: "oauth" }))).toMatchObject({
			code: "failed",
			message: "The provider's sign-in address is not an http or https URL",
		});
	});

	it("answers the queries and intents sent while a sign-in waits for the user", async () => {
		const { conversation, invoker, setLogin } = await setup();
		const finish = Promise.withResolvers<void>();
		setLogin(async (callbacks) => {
			callbacks.onAuth({ url: "https://sub.invalid/authorize" });
			await finish.promise;
			return { refresh: "refresh", access: "access", expires: Date.now() + 3_600_000 };
		});
		const login = invoker.intent("auth.login", { provider: "test-sub", method: "oauth" });
		void login.catch(() => undefined);
		await nextRequest(invoker, "provider_auth");
		// Each answers while the sign-in waits; more of them, over time, than a connection holds for its lane (256).
		for (let index = 0; index < 300; index++) {
			if (index % 2 === 0) expect((await invoker.query("settings")).profile).toBeDefined();
			else expect((await invoker.query("conversation_info")).cwd).toBeDefined();
		}
		expect((await invoker.intent("set_session_name", { name: "while signing in" })).type).toBe("accepted");
		expect(conversation.session.modelRegistry.authStorage.get("test-sub")).toBeUndefined();

		finish.resolve();
		expect((await login).result).toEqual({});
		expect(conversation.session.modelRegistry.authStorage.get("test-sub")).toMatchObject({ type: "oauth" });
	});

	it("takes a pasted redirect URL as the answer to a manual sign-in", async () => {
		const { conversation, invoker } = await setup();
		let pasted: string | undefined;
		conversation.session.modelRegistry.client.registerOAuthProvider({
			id: "test-callback",
			name: "Test Callback",
			usesCallbackServer: true,
			login: async (callbacks) => {
				callbacks.onAuth({ url: "https://callback.invalid/authorize" });
				pasted = await callbacks.onManualCodeInput?.();
				return { refresh: "refresh", access: "access", expires: Date.now() + 3_600_000 };
			},
			refreshToken: async (credentials) => credentials,
			getApiKey: (credentials) => credentials.access,
		});
		const login = invoker.intent("auth.login", { provider: "test-callback", method: "oauth" });
		const signIn = await nextRequest(invoker, "provider_auth");
		expect(signIn.request).toMatchObject({ flow: "manual", url: "https://callback.invalid/authorize" });
		invoker.answer(signIn.requestId, { value: "http://localhost/callback?code=pasted" });
		expect((await login).result).toEqual({});
		expect(pasted).toBe("http://localhost/callback?code=pasted");
		expect(conversation.session.modelRegistry.authStorage.get("test-callback")).toMatchObject({ type: "oauth" });
	});
});
