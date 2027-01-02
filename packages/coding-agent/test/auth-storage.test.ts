import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthProviderInterface } from "@hansjm10/volt-ai";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { clearConfigValueCache } from "../src/core/resolve-config-value.ts";

describe("AuthStorage", () => {
	let tempDir: string;
	let authJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(() => {
		tempDir = join(tmpdir(), `volt-test-auth-storage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		authJsonPath = join(tempDir, "auth.json");
	});

	afterEach(() => {
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true });
		}
		clearConfigValueCache();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	function writeAuthJson(data: Record<string, unknown>) {
		writeFileSync(authJsonPath, JSON.stringify(data));
	}

	function toShPath(value: string): string {
		return value.replace(/\\/g, "/").replace(/"/g, '\\"');
	}

	describe("API key resolution", () => {
		test("literal API key is returned directly", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "sk-ant-literal-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("sk-ant-literal-key");
		});

		test("apiKey with ! prefix executes command and uses stdout", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo test-api-key-from-command" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("test-api-key-from-command");
		});

		test("apiKey with ! prefix trims whitespace from command output", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo '  spaced-key  '" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("spaced-key");
		});

		test("apiKey with ! prefix handles multiline output (uses trimmed result)", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!printf 'line1\\nline2'" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("line1\nline2");
		});

		test("apiKey with ! prefix returns undefined on command failure", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!exit 1" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey with ! prefix returns undefined on nonexistent command", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!nonexistent-command-12345" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey with ! prefix returns undefined on empty output", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!printf ''" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBeUndefined();
		});

		test("apiKey with $ prefix resolves to env value", async () => {
			const originalEnv = process.env.TEST_AUTH_API_KEY_12345;
			process.env.TEST_AUTH_API_KEY_12345 = "env-api-key-value";

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: "$TEST_AUTH_API_KEY_12345" },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("env-api-key-value");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("apiKey env bag takes precedence over process.env", async () => {
			const originalEnv = process.env.TEST_AUTH_SCOPED_API_KEY_12345;
			process.env.TEST_AUTH_SCOPED_API_KEY_12345 = "process-env-value";

			try {
				writeAuthJson({
					anthropic: {
						type: "api_key",
						key: "$TEST_AUTH_SCOPED_API_KEY_12345",
						env: { TEST_AUTH_SCOPED_API_KEY_12345: "credential-env-value" },
					},
				});

				authStorage = AuthStorage.create(authJsonPath);

				expect(await authStorage.getApiKey("anthropic")).toBe("credential-env-value");
				expect(authStorage.getProviderEnv("anthropic")).toEqual({
					TEST_AUTH_SCOPED_API_KEY_12345: "credential-env-value",
				});
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_SCOPED_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_SCOPED_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("apiKey with braced env syntax resolves to env value", async () => {
			const originalEnv = process.env.TEST_AUTH_BRACED_API_KEY_12345;
			process.env.TEST_AUTH_BRACED_API_KEY_12345 = "braced-env-api-key-value";
			const bracedKey = "$" + "{TEST_AUTH_BRACED_API_KEY_12345}";

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: bracedKey },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("braced-env-api-key-value");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_BRACED_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_BRACED_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("apiKey interpolates braced env references inside literals", async () => {
			const originalPartA = process.env.TEST_AUTH_INTERPOLATED_PART_A_12345;
			const originalPartB = process.env.TEST_AUTH_INTERPOLATED_PART_B_12345;
			process.env.TEST_AUTH_INTERPOLATED_PART_A_12345 = "left";
			process.env.TEST_AUTH_INTERPOLATED_PART_B_12345 = "right";
			const interpolatedKey = [
				"$",
				"{TEST_AUTH_INTERPOLATED_PART_A_12345}_$",
				"{TEST_AUTH_INTERPOLATED_PART_B_12345}",
			].join("");

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: interpolatedKey },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("left_right");
			} finally {
				if (originalPartA === undefined) {
					delete process.env.TEST_AUTH_INTERPOLATED_PART_A_12345;
				} else {
					process.env.TEST_AUTH_INTERPOLATED_PART_A_12345 = originalPartA;
				}
				if (originalPartB === undefined) {
					delete process.env.TEST_AUTH_INTERPOLATED_PART_B_12345;
				} else {
					process.env.TEST_AUTH_INTERPOLATED_PART_B_12345 = originalPartB;
				}
			}
		});

		test("apiKey with $$ prefix escapes a leading dollar", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "$$TEST_AUTH_API_KEY_12345" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("$TEST_AUTH_API_KEY_12345");
		});

		test("apiKey with $! escapes a literal bang and still interpolates later env refs", async () => {
			const originalEnv = process.env.TEST_AUTH_API_KEY_12345;
			process.env.TEST_AUTH_API_KEY_12345 = "env-api-key-value";

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: "$!literal-$TEST_AUTH_API_KEY_12345" },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("!literal-env-api-key-value");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("plain API key is used directly even when it matches an env var", async () => {
			const originalEnv = process.env.TEST_AUTH_API_KEY_12345;
			process.env.TEST_AUTH_API_KEY_12345 = "env-api-key-value";

			try {
				writeAuthJson({
					anthropic: { type: "api_key", key: "TEST_AUTH_API_KEY_12345" },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("anthropic");

				expect(apiKey).toBe("TEST_AUTH_API_KEY_12345");
			} finally {
				if (originalEnv === undefined) {
					delete process.env.TEST_AUTH_API_KEY_12345;
				} else {
					process.env.TEST_AUTH_API_KEY_12345 = originalEnv;
				}
			}
		});

		test("literal public API key is not corrupted by the Windows PUBLIC env var", async () => {
			const originalPublic = process.env.PUBLIC;
			process.env.PUBLIC = "C:\\Users\\Public";

			try {
				writeAuthJson({
					opencode: { type: "api_key", key: "public" },
				});

				authStorage = AuthStorage.create(authJsonPath);
				const apiKey = await authStorage.getApiKey("opencode");

				expect(apiKey).toBe("public");
			} finally {
				if (originalPublic === undefined) {
					delete process.env.PUBLIC;
				} else {
					process.env.PUBLIC = originalPublic;
				}
			}
		});

		test("apiKey as literal value is used directly when not an env var", async () => {
			// Make sure this isn't an env var
			delete process.env.literal_api_key_value;

			writeAuthJson({
				anthropic: { type: "api_key", key: "literal_api_key_value" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("literal_api_key_value");
		});

		test("apiKey command can use shell features like pipes", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo 'hello world' | tr ' ' '-'" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("hello-world");
		});

		describe("caching", () => {
			test("command is only executed once per process", async () => {
				// Use a command that writes to a file to count invocations
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo "key-value"'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				authStorage = AuthStorage.create(authJsonPath);

				// Call multiple times
				await authStorage.getApiKey("anthropic");
				await authStorage.getApiKey("anthropic");
				await authStorage.getApiKey("anthropic");

				// Command should have only run once
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("cache persists across AuthStorage instances", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo "key-value"'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				// Create multiple AuthStorage instances
				const storage1 = AuthStorage.create(authJsonPath);
				await storage1.getApiKey("anthropic");

				const storage2 = AuthStorage.create(authJsonPath);
				await storage2.getApiKey("anthropic");

				// Command should still have only run once
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("clearConfigValueCache allows command to run again", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; echo "key-value"'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				authStorage = AuthStorage.create(authJsonPath);
				await authStorage.getApiKey("anthropic");

				// Clear cache and call again
				clearConfigValueCache();
				await authStorage.getApiKey("anthropic");

				// Command should have run twice
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(2);
			});

			test("different commands are cached separately", async () => {
				writeAuthJson({
					anthropic: { type: "api_key", key: "!echo key-anthropic" },
					openai: { type: "api_key", key: "!echo key-openai" },
				});

				authStorage = AuthStorage.create(authJsonPath);

				const keyA = await authStorage.getApiKey("anthropic");
				const keyB = await authStorage.getApiKey("openai");

				expect(keyA).toBe("key-anthropic");
				expect(keyB).toBe("key-openai");
			});

			test("failed commands are cached (not retried)", async () => {
				const counterFile = join(tempDir, "counter");
				writeFileSync(counterFile, "0");

				const counterPath = toShPath(counterFile);
				const command = `!sh -c 'count=$(cat "${counterPath}"); echo $((count + 1)) > "${counterPath}"; exit 1'`;
				writeAuthJson({
					anthropic: { type: "api_key", key: command },
				});

				authStorage = AuthStorage.create(authJsonPath);

				// Call multiple times - all should return undefined
				const key1 = await authStorage.getApiKey("anthropic");
				const key2 = await authStorage.getApiKey("anthropic");

				expect(key1).toBeUndefined();
				expect(key2).toBeUndefined();

				// Command should have only run once despite failures
				const count = parseInt(readFileSync(counterFile, "utf-8").trim(), 10);
				expect(count).toBe(1);
			});

			test("environment variables are not cached (changes are picked up)", async () => {
				const envVarName = "TEST_AUTH_KEY_CACHE_TEST_98765";
				const originalEnv = process.env[envVarName];

				try {
					process.env[envVarName] = "first-value";

					writeAuthJson({
						anthropic: { type: "api_key", key: `$${envVarName}` },
					});

					authStorage = AuthStorage.create(authJsonPath);

					const key1 = await authStorage.getApiKey("anthropic");
					expect(key1).toBe("first-value");

					// Change env var
					process.env[envVarName] = "second-value";

					const key2 = await authStorage.getApiKey("anthropic");
					expect(key2).toBe("second-value");
				} finally {
					if (originalEnv === undefined) {
						delete process.env[envVarName];
					} else {
						process.env[envVarName] = originalEnv;
					}
				}
			});
		});
	});

	describe("subscription usage", () => {
		test("ignores API keys, runtime overrides, and fallback credentials", async () => {
			const providerId = `usage-api-key-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const fetchSubscriptionUsage = vi.fn(async () => ({
				status: "error" as const,
				error: { code: "unavailable" as const, message: "should not run" },
			}));
			const provider: OAuthProviderInterface = {
				id: providerId,
				name: "Usage API Key Provider",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials) {
					return credentials;
				},
				getApiKey(credentials) {
					return credentials.access;
				},
				fetchSubscriptionUsage,
			};

			authStorage = AuthStorage.inMemory({
				[providerId]: { type: "api_key", key: "stored-api-key" },
			});
			authStorage.setRuntimeApiKey(providerId, "runtime-api-key");
			authStorage.setFallbackResolver(() => "fallback-api-key");

			expect(await authStorage.fetchSubscriptionUsage(provider)).toBeUndefined();
			expect(fetchSubscriptionUsage).not.toHaveBeenCalled();
		});

		test("refreshes expired OAuth credentials under lock and persists them before fetching usage", async () => {
			const providerId = `usage-oauth-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const refreshToken = vi.fn(async (credentials: OAuthCredentials) => ({
				...credentials,
				access: "refreshed-access-token",
				expires: Date.now() + 60_000,
			}));
			const fetchSubscriptionUsage = vi.fn(async (_credentials: OAuthCredentials) => ({
				status: "success" as const,
				snapshot: {
					providerId,
					fetchedAt: Date.now(),
					limits: [{ id: "session", label: "Session", usedPercent: 25 }],
				},
			}));
			const provider: OAuthProviderInterface = {
				id: providerId,
				name: "Usage OAuth Provider",
				async login() {
					throw new Error("Not used in this test");
				},
				refreshToken,
				getApiKey(credentials) {
					return credentials.access;
				},
				fetchSubscriptionUsage,
			};
			writeAuthJson({
				[providerId]: {
					type: "oauth",
					refresh: "refresh-token",
					access: "expired-access-token",
					expires: Date.now() - 10_000,
				},
			});

			authStorage = AuthStorage.create(authJsonPath);
			const result = await authStorage.fetchSubscriptionUsage(provider);

			expect(result).toMatchObject({ status: "success", snapshot: { providerId } });
			expect(refreshToken).toHaveBeenCalledOnce();
			expect(fetchSubscriptionUsage).toHaveBeenCalledWith(
				expect.objectContaining({ access: "refreshed-access-token" }),
				{},
			);
			const persisted = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<
				string,
				{ access: string; type: string }
			>;
			expect(persisted[providerId]).toMatchObject({
				type: "oauth",
				access: "refreshed-access-token",
			});
		});
	});

	describe("oauth providers", () => {
		test("resolves an OAuth API key only through the caller's OAuth provider", async () => {
			authStorage = AuthStorage.inMemory({
				"custom-oauth": { type: "oauth", access: "access", refresh: "refresh", expires: Date.now() + 60_000 },
			});
			const oauthProvider: OAuthProviderInterface = {
				id: "custom-oauth",
				name: "Custom OAuth",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials) {
					return credentials;
				},
				getApiKey(credentials) {
					return `key-${credentials.access}`;
				},
			};

			expect(await authStorage.getApiKey("custom-oauth")).toBeUndefined();
			expect(await authStorage.getApiKey("custom-oauth", { oauthProvider })).toBe("key-access");
		});

		test("login stores credentials under the provider id", async () => {
			authStorage = AuthStorage.inMemory();
			await authStorage.login(
				{
					id: "custom-oauth",
					name: "Custom OAuth",
					async login() {
						return { access: "access", refresh: "refresh", expires: 1 };
					},
					async refreshToken(credentials) {
						return credentials;
					},
					getApiKey(credentials) {
						return credentials.access;
					},
				},
				{
					onAuth: () => {},
					onDeviceCode: () => {},
					onPrompt: async () => "",
					onSelect: async () => undefined,
				},
			);

			expect(authStorage.get("custom-oauth")).toEqual({
				type: "oauth",
				access: "access",
				refresh: "refresh",
				expires: 1,
			});
		});

		test.each([
			[undefined, undefined, undefined],
			["0.0.0.0", undefined, "0.0.0.0"],
			["0.0.0.0", "localhost", "localhost"],
		])("login reads VOLT_OAUTH_CALLBACK_HOST=%s as the callback host (caller: %s)", async (env, caller, expected) => {
			vi.stubEnv("VOLT_OAUTH_CALLBACK_HOST", env);
			authStorage = AuthStorage.inMemory();
			let callbackHost: string | undefined;
			try {
				await authStorage.login(
					{
						id: "custom-oauth",
						name: "Custom OAuth",
						async login(callbacks) {
							callbackHost = callbacks.callbackHost;
							return { access: "access", refresh: "refresh", expires: 1 };
						},
						async refreshToken(credentials) {
							return credentials;
						},
						getApiKey(credentials) {
							return credentials.access;
						},
					},
					{
						onAuth: () => {},
						onDeviceCode: () => {},
						onPrompt: async () => "",
						onSelect: async () => undefined,
						...(caller === undefined ? {} : { callbackHost: caller }),
					},
				);
			} finally {
				vi.unstubAllEnvs();
			}
			expect(callbackHost).toBe(expected);
		});
	});

	describe("oauth lock compromise handling", () => {
		test.each(["rotation", "logout"])("refuses a concurrent in-memory %s until refresh finishes", async (edit) => {
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const oauthProvider: OAuthProviderInterface = {
				id: "subscription",
				name: "Test Subscription",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials) {
					started.resolve();
					await finish.promise;
					return { ...credentials, access: "fresh", expires: Date.now() + 60_000 };
				},
				getApiKey: (credentials) => credentials.access,
			};
			authStorage = AuthStorage.inMemory({
				subscription: { type: "oauth", access: "expired", refresh: "refresh", expires: 0 },
				other: { type: "api_key", key: "old" },
			});
			const change = () =>
				edit === "rotation" ? authStorage.setApiKey("other", "new") : authStorage.logout("other");
			const refresh = authStorage.getApiKey(oauthProvider.id, { oauthProvider });
			await started.promise;
			const result = change();
			finish.resolve();
			expect(await refresh).toBe("fresh");
			expect(result).toEqual({ ok: false, reason: "locked" });
			expect(authStorage.get("other")).toEqual({ type: "api_key", key: "old" });
			expect(change().ok).toBe(true);
			authStorage.reload();
			expect(authStorage.get("other")).toEqual(edit === "rotation" ? { type: "api_key", key: "new" } : undefined);
			expect(authStorage.get("subscription")).toMatchObject({ access: "fresh" });
		});

		test("returns undefined on compromised lock and allows a later retry", async () => {
			const providerId = `test-oauth-provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const oauthProvider: OAuthProviderInterface = {
				id: providerId,
				name: "Test OAuth Provider",
				async login() {
					throw new Error("Not used in this test");
				},
				async refreshToken(credentials) {
					return {
						...credentials,
						access: "refreshed-access-token",
						expires: Date.now() + 60_000,
					};
				},
				getApiKey(credentials) {
					return `Bearer ${credentials.access}`;
				},
			};

			writeAuthJson({
				[providerId]: {
					type: "oauth",
					refresh: "refresh-token",
					access: "expired-access-token",
					expires: Date.now() - 10_000,
				},
			});

			authStorage = AuthStorage.create(authJsonPath);

			const realLock = lockfile.lock.bind(lockfile);
			const lockSpy = vi.spyOn(lockfile, "lock");
			lockSpy.mockImplementationOnce(async (file, options) => {
				options?.onCompromised?.(new Error("Unable to update lock within the stale threshold"));
				return realLock(file, options);
			});

			const firstTry = await authStorage.getApiKey(providerId, { oauthProvider });
			expect(firstTry).toBeUndefined();

			lockSpy.mockRestore();

			const secondTry = await authStorage.getApiKey(providerId, { oauthProvider });
			expect(secondTry).toBe("Bearer refreshed-access-token");
		});
	});

	describe("API key rotation", () => {
		const env = { VOLT_TEST_SLOT: "old", API_KEY: "old", OTHER: "other", EMPTY: "" };
		const rotated = { ...env, VOLT_TEST_SLOT: "new" };
		const braced = "$" + "{VOLT_TEST_SLOT}";
		test.each([
			// Stored expression, replacement, saved expression, saved env, resolved key.
			["$VOLT_TEST_SLOT", "new", "$VOLT_TEST_SLOT", rotated, "new"],
			[braced, "new", braced, rotated, "new"],
			["old", "new", "new", env, "new"],
			["$VOLT_TEST_PROCESS_ONLY", "new", "new", env, "new"],
			["$VOLT_TEST_MISSING", "new", "new", env, "new"],
			["$EMPTY", "new", "new", env, "new"],
			["prefix-$VOLT_TEST_SLOT", "new", "new", env, "new"],
			["$VOLT_TEST_SLOT$VOLT_TEST_SLOT", "new", "new", env, "new"],
			["$$VOLT_TEST_SLOT", "new", "new", env, "new"],
			["!echo $VOLT_TEST_SLOT", "new", "new", env, "new"],
			["$VOLT_TEST_SLOT", "!echo new", "!echo new", env, "new"],
			["$VOLT_TEST_SLOT", "$OTHER", "$OTHER", env, "other"],
			["$VOLT_TEST_SLOT", "prefix-$OTHER", "prefix-$OTHER", env, "prefix-other"],
			["$VOLT_TEST_SLOT", "$$OTHER", "$$OTHER", env, "$OTHER"],
			["$VOLT_TEST_SLOT", "$!literal", "$!literal", env, "!literal"],
		] as const)(
			"rotates %s to %s without guessing or editing process variables",
			async (key, input, saved, expectedEnv, resolved) => {
				vi.stubEnv("VOLT_TEST_SLOT", "process");
				vi.stubEnv("VOLT_TEST_PROCESS_ONLY", "process-only");
				vi.stubEnv("VOLT_TEST_MISSING", undefined);
				writeAuthJson({ test: { type: "api_key", key, env } });
				authStorage = AuthStorage.create(authJsonPath);
				authStorage.setApiKey("test", input);

				const expected = { type: "api_key", key: saved, env: expectedEnv };
				expect(authStorage.get("test")).toStrictEqual(expected);
				expect(AuthStorage.create(authJsonPath).get("test")).toStrictEqual(expected);
				expect(await authStorage.getApiKey("test")).toBe(resolved);
				expect(process.env.VOLT_TEST_SLOT).toBe("process");
				expect(process.env.VOLT_TEST_PROCESS_ONLY).toBe("process-only");
				expect(process.env.VOLT_TEST_MISSING).toBeUndefined();
			},
		);
	});

	describe("persistence semantics", () => {
		test("explicit set replaces the whole credential, including in memory", () => {
			for (const storage of [AuthStorage.create(authJsonPath), AuthStorage.inMemory()]) {
				storage.set("test", { type: "api_key", key: "old", env: { A: "one" } });
				storage.setApiKey("test", "rotated");
				expect(storage.get("test")).toStrictEqual({ type: "api_key", key: "rotated", env: { A: "one" } });
				storage.set("test", { type: "api_key", key: "second", env: { B: "two" } });
				storage.reload();
				expect(storage.getProviderEnv("test")).toEqual({ B: "two" });
				storage.set("test", { type: "api_key", key: "third" });
				storage.reload();
				expect(storage.get("test")).toStrictEqual({ type: "api_key", key: "third" });
				storage.remove("test");
				storage.reload();
				expect(storage.list()).toEqual([]);
			}
		});

		test.each(["", "null", "[]", "42", '"text"', '{"test":secret-excerpt}'])(
			"rejects edits to invalid auth.json (%j), retaining memory until a retry succeeds",
			(raw) => {
				const stored = { test: { type: "api_key", key: "$SLOT", env: { SLOT: "old" } } };
				writeAuthJson(stored);
				authStorage = AuthStorage.create(authJsonPath);
				writeFileSync(authJsonPath, raw);
				authStorage.reload();
				expect(authStorage.set("other", { type: "api_key", key: "new" })).toMatchObject({ ok: false });
				expect(authStorage.remove("test")).toMatchObject({ ok: false });
				expect(authStorage.setApiKey("test", "rotated")).toMatchObject({ ok: false });
				expect(authStorage.getAll()).toStrictEqual(stored);
				expect(readFileSync(authJsonPath, "utf8")).toBe(raw);

				writeAuthJson(stored);
				expect(authStorage.setApiKey("test", "rotated")).toMatchObject({ ok: true });
				expect(authStorage.getProviderEnv("test")).toEqual({ SLOT: "rotated" });
				expect(AuthStorage.create(authJsonPath).getAll()).toEqual(authStorage.getAll());
				const errors = authStorage.drainErrors();
				expect(errors).toHaveLength(4);
				for (const error of errors) {
					expect(error.message).toContain("JSON");
					expect(error.message).not.toContain("secret");
					expect(error.cause).toBeUndefined();
				}
				expect(authStorage.drainErrors()).toEqual([]);
			},
		);

		test("set preserves unrelated external edits", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "old-anthropic" },
				openai: { type: "api_key", key: "openai-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);

			// Simulate external edit while process is running
			writeAuthJson({
				anthropic: { type: "api_key", key: "old-anthropic" },
				openai: { type: "api_key", key: "openai-key" },
				google: { type: "api_key", key: "google-key" },
			});

			authStorage.set("anthropic", { type: "api_key", key: "new-anthropic" });

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(updated.anthropic.key).toBe("new-anthropic");
			expect(updated.openai.key).toBe("openai-key");
			expect(updated.google.key).toBe("google-key");
		});

		test("remove preserves unrelated external edits", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
				openai: { type: "api_key", key: "openai-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);

			// Simulate external edit while process is running
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
				openai: { type: "api_key", key: "openai-key" },
				google: { type: "api_key", key: "google-key" },
			});

			authStorage.remove("anthropic");

			const updated = JSON.parse(readFileSync(authJsonPath, "utf-8")) as Record<string, { key: string }>;
			expect(updated.anthropic).toBeUndefined();
			expect(updated.openai.key).toBe("openai-key");
			expect(updated.google.key).toBe("google-key");
		});

		test("does not overwrite malformed auth file after load error", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");

			authStorage.reload();
			authStorage.set("openai", { type: "api_key", key: "openai-key" });

			const raw = readFileSync(authJsonPath, "utf-8");
			expect(raw).toBe("{invalid-json");
		});

		test("reload records parse errors and drainErrors clears buffer", () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(authJsonPath, "{invalid-json", "utf-8");

			authStorage.reload();

			// Keeps previous in-memory data on reload failure
			expect(authStorage.get("anthropic")).toEqual({ type: "api_key", key: "anthropic-key" });

			const firstDrain = authStorage.drainErrors();
			expect(firstDrain.length).toBeGreaterThan(0);
			expect(firstDrain[0]).toBeInstanceOf(Error);

			const secondDrain = authStorage.drainErrors();
			expect(secondDrain).toHaveLength(0);
		});

		test("reload revokes cached credentials when auth.json is permanently deleted", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			rmSync(authJsonPath);

			authStorage.reload();

			expect(existsSync(authJsonPath)).toBe(false);
			expect(authStorage.get("anthropic")).toBeUndefined();
			expect(await authStorage.getApiKey("anthropic")).toBeUndefined();
		});

		test("explicit reload does not infer retention from an auth.json.bak sibling", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "anthropic-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			writeFileSync(`${authJsonPath}.bak`, readFileSync(authJsonPath, "utf8"));
			rmSync(authJsonPath);

			authStorage.reload();

			expect(authStorage.get("anthropic")).toBeUndefined();
			expect(await authStorage.getApiKey("anthropic")).toBeUndefined();
		});
	});

	describe("auth status", () => {
		test("does not expose stored API keys or OAuth tokens", () => {
			authStorage = AuthStorage.inMemory({
				anthropic: { type: "api_key", key: "secret-api-key" },
				openai: {
					type: "oauth",
					access: "secret-access-token",
					refresh: "secret-refresh-token",
					expires: Date.now() + 1000,
				},
			});

			expect(authStorage.getAuthStatus("anthropic")).toEqual({ configured: true, source: "stored" });
			expect(authStorage.getAuthStatus("openai")).toEqual({ configured: true, source: "stored" });
			expect(JSON.stringify(authStorage.getAuthStatus("anthropic"))).not.toContain("secret-api-key");
			expect(JSON.stringify(authStorage.getAuthStatus("openai"))).not.toContain("secret-access-token");
			expect(JSON.stringify(authStorage.getAuthStatus("openai"))).not.toContain("secret-refresh-token");
		});
	});

	describe("runtime overrides", () => {
		test("runtime override takes priority over auth.json", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo stored-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.setRuntimeApiKey("anthropic", "runtime-key");

			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("runtime-key");
		});

		test("removing runtime override falls back to auth.json", async () => {
			writeAuthJson({
				anthropic: { type: "api_key", key: "!echo stored-key" },
			});

			authStorage = AuthStorage.create(authJsonPath);
			authStorage.setRuntimeApiKey("anthropic", "runtime-key");
			authStorage.removeRuntimeApiKey("anthropic");

			const apiKey = await authStorage.getApiKey("anthropic");

			expect(apiKey).toBe("stored-key");
		});
	});
});
