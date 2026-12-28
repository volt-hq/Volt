/**
 * Credential storage for API keys and OAuth tokens.
 * Handles loading, saving, and refreshing credentials from auth.json.
 *
 * Uses file locking to prevent race conditions when multiple volt instances
 * try to refresh tokens simultaneously.
 */

import type {
	OAuthCredentials,
	OAuthLoginCallbacks,
	OAuthProviderInterface,
	SubscriptionUsageFetchOptions,
	SubscriptionUsageResult,
} from "@hansjm10/volt-ai";
import { existsSync, lstatSync, readFileSync } from "fs";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { getAgentDir } from "../config.ts";
import { writeDurableAtomicFileSync } from "../utils/durable-atomic-write.ts";
import { jsonFileErrorReason } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import {
	ensurePrivateDirectorySync,
	hardenPrivateRegularFileSync,
	PRIVATE_DIRECTORY_MODE,
	PRIVATE_FILE_MODE,
	writePrivateNewFileSync,
} from "../utils/private-files.ts";
import { findEnvKeys, getEnvApiKey } from "./env-api-keys.ts";
import { getSingleConfigValuePart, resolveConfigValue } from "./resolve-config-value.ts";

export type ApiKeyCredential = {
	type: "api_key";
	key: string;
	env?: Record<string, string>;
};

export type OAuthCredential = {
	type: "oauth";
} & OAuthCredentials;

export type AuthCredential = ApiKeyCredential | OAuthCredential;

export type AuthStorageData = Record<string, AuthCredential>;

export type AuthStorageChange =
	| { ok: true; removed?: AuthCredential["type"] }
	| { ok: false; reason: "invalid" | "locked" | "storage" | "unconfirmed" };

class InvalidAuthFileError extends SyntaxError {}

export type AuthStatus = {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
	label?: string;
};

export interface AuthStorageReloadOptions {
	/**
	 * Preserve cached data only when the caller has verified that a missing
	 * auth.json is represented by the recognized sibling auth.json.bak file.
	 */
	preserveMissingFileFromBackup?: boolean;
}

type LockResult<T> = {
	result: T;
	next?: string;
};

export interface AuthStorageBackend {
	readCurrent(): string | undefined;
	hasRecognizedTemporaryBackup?(): boolean;
	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T;
	withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T>;
}

export class FileAuthStorageBackend implements AuthStorageBackend {
	private authPath: string;

	constructor(authPath: string = join(getAgentDir(), "auth.json")) {
		this.authPath = normalizePath(authPath);
	}

	private ensureParentDir(): void {
		ensurePrivateDirectorySync(dirname(this.authPath));
	}

	private ensureFileExists(): void {
		if (!existsSync(this.authPath)) {
			try {
				writePrivateNewFileSync(this.authPath, "{}");
			} catch (error) {
				if (!isErrnoException(error, "EEXIST")) {
					throw error;
				}
			}
		}
		hardenPrivateRegularFileSync(this.authPath);
	}

	private writeCurrent(content: string): void {
		writeDurableAtomicFileSync(this.authPath, content, {
			directoryMode: PRIVATE_DIRECTORY_MODE,
			fileMode: PRIVATE_FILE_MODE,
		});
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire auth storage lock");
	}

	/** Reads without the lock: a writer replaces the file whole, so this sees the old text or the new one. */
	readCurrent(): string | undefined {
		this.ensureParentDir();
		try {
			if (!existsSync(this.authPath)) return undefined;
			hardenPrivateRegularFileSync(this.authPath);
			return readFileSync(this.authPath, "utf-8");
		} catch (error) {
			if (isErrnoException(error, "ENOENT")) return undefined;
			throw error;
		}
	}

	hasRecognizedTemporaryBackup(): boolean {
		if (existsSync(this.authPath)) {
			return false;
		}
		try {
			return lstatSync(`${this.authPath}.bak`).isFile();
		} catch {
			return false;
		}
	}

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => void) | undefined;
		try {
			release = this.acquireLockSyncWithRetry(this.authPath);
			hardenPrivateRegularFileSync(this.authPath);
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = fn(current);
			if (next !== undefined) {
				this.writeCurrent(next);
			}
			return result;
		} finally {
			if (release) {
				release();
			}
		}
	}

	async withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T> {
		this.ensureParentDir();
		this.ensureFileExists();

		let release: (() => Promise<void>) | undefined;
		let lockCompromised = false;
		let lockCompromisedError: Error | undefined;
		const throwIfCompromised = () => {
			if (lockCompromised) {
				throw lockCompromisedError ?? new Error("Auth storage lock was compromised");
			}
		};

		try {
			release = await lockfile.lock(this.authPath, {
				retries: {
					retries: 10,
					factor: 2,
					minTimeout: 100,
					maxTimeout: 10000,
					randomize: true,
				},
				stale: 30000,
				onCompromised: (err) => {
					lockCompromised = true;
					lockCompromisedError = err;
				},
			});

			throwIfCompromised();
			hardenPrivateRegularFileSync(this.authPath);
			const current = existsSync(this.authPath) ? readFileSync(this.authPath, "utf-8") : undefined;
			const { result, next } = await fn(current);
			throwIfCompromised();
			if (next !== undefined) {
				this.writeCurrent(next);
			}
			throwIfCompromised();
			return result;
		} finally {
			if (release) {
				try {
					await release();
				} catch {
					// Ignore unlock errors when lock is compromised.
				}
			}
		}
	}
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

export class InMemoryAuthStorageBackend implements AuthStorageBackend {
	private value: string | undefined;
	private asyncLock?: Promise<void>;

	readCurrent(): string | undefined {
		return this.value;
	}

	withLock<T>(fn: (current: string | undefined) => LockResult<T>): T {
		// A synchronous edit cannot wait for a refresh to commit its snapshot.
		if (this.asyncLock) throw Object.assign(new Error("Auth storage is locked"), { code: "ELOCKED" });
		const { result, next } = fn(this.value);
		if (next !== undefined) {
			this.value = next;
		}
		return result;
	}

	async withLockAsync<T>(fn: (current: string | undefined) => Promise<LockResult<T>>): Promise<T> {
		while (this.asyncLock) await this.asyncLock;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.asyncLock = promise;
		try {
			const { result, next } = await fn(this.value);
			if (next !== undefined) {
				this.value = next;
			}
			return result;
		} finally {
			this.asyncLock = undefined;
			resolve();
		}
	}
}

export interface GetApiKeyOptions {
	/** Resolve the models.json fallback. Default: true. */
	includeFallback?: boolean;
	/** OAuth implementation for a stored OAuth credential; without it an OAuth credential resolves no key. */
	oauthProvider?: OAuthProviderInterface;
}

/**
 * Credential storage backed by a JSON file, and the credential resolution order. OAuth
 * implementations come from the caller (ModelRegistry's AI client), so one storage can serve
 * registries with different OAuth providers.
 */
export class AuthStorage {
	private data: AuthStorageData = {};
	private runtimeOverrides: Map<string, string> = new Map();
	private fallbackResolver?: (provider: string) => string | undefined;
	private errors: Error[] = [];
	private storage: AuthStorageBackend;

	private constructor(storage: AuthStorageBackend) {
		this.storage = storage;
		this.reload();
	}

	static create(authPath?: string): AuthStorage {
		return new AuthStorage(new FileAuthStorageBackend(authPath ?? join(getAgentDir(), "auth.json")));
	}

	static fromStorage(storage: AuthStorageBackend): AuthStorage {
		return new AuthStorage(storage);
	}

	static inMemory(data: AuthStorageData = {}): AuthStorage {
		const storage = new InMemoryAuthStorageBackend();
		storage.withLock(() => ({ result: undefined, next: JSON.stringify(data, null, 2) }));
		return AuthStorage.fromStorage(storage);
	}

	/**
	 * Set a runtime API key override (not persisted to disk).
	 * Used for CLI --api-key flag.
	 */
	setRuntimeApiKey(provider: string, apiKey: string): void {
		this.runtimeOverrides.set(provider, apiKey);
	}

	/**
	 * Remove a runtime API key override.
	 */
	removeRuntimeApiKey(provider: string): void {
		this.runtimeOverrides.delete(provider);
	}

	/**
	 * Set a fallback resolver for API keys not found in auth.json or env vars.
	 * Used for custom provider keys from models.json.
	 */
	setFallbackResolver(resolver: (provider: string) => string | undefined): void {
		this.fallbackResolver = resolver;
	}

	private recordError(error: unknown, fallback: string): AuthStorageChange {
		if (error instanceof InvalidAuthFileError) {
			this.errors.push(error);
			return { ok: false, reason: "invalid" };
		}
		if (isErrnoException(error, "ELOCKED")) {
			this.errors.push(new Error("Lock file is already being held"));
			return { ok: false, reason: "locked" };
		}
		// Keep private-file refusals, but never retain arbitrary backend messages or causes.
		const refusal =
			error instanceof Error &&
			error.message.match(
				/^Refusing to use (?:non-regular private file|multiply-linked private file|non-directory private path):/,
			);
		this.errors.push(new Error(refusal ? `${refusal[0]} auth.json` : fallback));
		return { ok: false, reason: "storage" };
	}

	private parseStorageData(content: string | undefined): AuthStorageData {
		if (content === undefined) return {};
		let data: unknown;
		try {
			data = JSON.parse(content);
		} catch (error) {
			// The original parser error can quote credentials. Do not keep it as a cause.
			throw new InvalidAuthFileError(`Invalid JSON in auth.json: ${jsonFileErrorReason(error)}`);
		}
		if (typeof data !== "object" || data === null || Array.isArray(data)) {
			throw new InvalidAuthFileError("auth.json must be a JSON object");
		}
		return data as AuthStorageData;
	}

	/**
	 * Reload credentials from storage.
	 */
	reload(options: AuthStorageReloadOptions = {}): void {
		try {
			const content = this.storage.readCurrent();
			if (
				content === undefined &&
				options.preserveMissingFileFromBackup &&
				this.storage.hasRecognizedTemporaryBackup?.()
			) {
				return;
			}
			this.data = this.parseStorageData(content);
		} catch (error) {
			this.recordError(error, "Could not read auth.json");
		}
	}

	/** Derive the edit from the locked file, and publish the snapshot only after the write succeeds. */
	private editProvider(
		provider: string,
		edit: (stored: AuthCredential | undefined) => AuthCredential | undefined,
	): AuthStorageChange {
		let writeRequested = false;
		try {
			const { data, removed } = this.storage.withLock((current) => {
				let data = this.parseStorageData(current);
				const stored = Object.hasOwn(data, provider) ? data[provider] : undefined;
				const credential = edit(stored);
				let removed: AuthCredential["type"] | undefined;
				if (credential) {
					data = { ...data, [provider]: credential };
				} else {
					if (stored === undefined) return { result: { data, removed } };
					if (stored?.type !== "api_key" && stored?.type !== "oauth") {
						throw new InvalidAuthFileError("Invalid credential type in auth.json");
					}
					removed = stored.type;
					delete data[provider];
				}
				const next = JSON.stringify(data, null, 2);
				writeRequested = true;
				return { result: { data, removed }, next };
			});
			this.data = data;
			return removed ? { ok: true, removed } : { ok: true };
		} catch (error) {
			if (writeRequested) {
				// A directory sync or unlock can fail after the atomic replacement.
				this.reload();
				this.errors.push(new Error("Could not confirm that changes were saved to auth.json"));
				return { ok: false, reason: "unconfirmed" };
			}
			return this.recordError(error, "Could not save auth.json");
		}
	}

	/**
	 * Get credential for a provider.
	 */
	get(provider: string): AuthCredential | undefined {
		return this.data[provider] ?? undefined;
	}

	/**
	 * Get provider-scoped environment values for an API key credential.
	 */
	getProviderEnv(provider: string): Record<string, string> | undefined {
		const cred = this.data[provider];
		return cred?.type === "api_key" && cred.env ? { ...cred.env } : undefined;
	}

	/** Replace the whole credential, including any provider settings. */
	set(provider: string, credential: AuthCredential): AuthStorageChange {
		return this.editProvider(provider, () => credential);
	}

	/** Change only the key of an existing API-key login, keeping its provider settings. */
	setApiKey(provider: string, key: string): AuthStorageChange {
		return this.editProvider(provider, (stored) => {
			if (stored?.type !== "api_key" || !stored.env) return { type: "api_key", key };
			const { env } = stored;
			const source = typeof stored.key === "string" ? getSingleConfigValuePart(stored.key) : undefined;
			if (source?.type === "env" && Object.hasOwn(env, source.name) && env[source.name]) {
				// Headers may use this same variable. Only a literal can move into env unchanged.
				const replacement = getSingleConfigValuePart(key);
				if (replacement?.type === "literal" && replacement.value === key) {
					return { type: "api_key", key: stored.key, env: { ...env, [source.name]: key } };
				}
			}
			return { type: "api_key", key, env };
		});
	}

	/** Remove the credential for a provider, if present. */
	remove(provider: string): AuthStorageChange {
		return this.editProvider(provider, () => undefined);
	}

	/**
	 * List all providers with credentials.
	 */
	list(): string[] {
		return Object.keys(this.data);
	}

	/**
	 * Check if credentials exist for a provider in auth.json.
	 */
	has(provider: string): boolean {
		return provider in this.data;
	}

	/**
	 * Check if any form of auth is configured for a provider.
	 * Unlike getApiKey(), this doesn't refresh OAuth tokens.
	 */
	hasAuth(provider: string): boolean {
		if (this.runtimeOverrides.has(provider)) return true;
		if (this.data[provider]) return true;
		if (getEnvApiKey(provider)) return true;
		if (this.fallbackResolver?.(provider)) return true;
		return false;
	}

	/**
	 * Return auth status without exposing credential values or refreshing tokens.
	 */
	getAuthStatus(provider: string): AuthStatus {
		if (this.data[provider]) {
			return { configured: true, source: "stored" };
		}

		if (this.runtimeOverrides.has(provider)) {
			return { configured: false, source: "runtime", label: "--api-key" };
		}

		const envKeys = findEnvKeys(provider);
		if (envKeys?.[0]) {
			return { configured: false, source: "environment", label: envKeys[0] };
		}

		if (this.fallbackResolver?.(provider)) {
			return { configured: false, source: "fallback", label: "custom provider config" };
		}

		return { configured: false };
	}

	/**
	 * Get all credentials.
	 */
	getAll(): AuthStorageData {
		return { ...this.data };
	}

	drainErrors(): Error[] {
		const drained = [...this.errors];
		this.errors = [];
		return drained;
	}

	/**
	 * Login to an OAuth provider and store its credentials under the provider id.
	 * A login cancelled through its signal stores nothing, even when the provider finishes.
	 */
	async login(provider: OAuthProviderInterface, callbacks: OAuthLoginCallbacks): Promise<AuthStorageChange> {
		const callbackHost = callbacks.callbackHost ?? process.env.VOLT_OAUTH_CALLBACK_HOST;
		const credentials = await provider.login(callbackHost ? { ...callbacks, callbackHost } : callbacks);
		callbacks.signal?.throwIfAborted();
		return this.set(provider.id, { type: "oauth", ...credentials });
	}

	/**
	 * Logout from a provider.
	 */
	logout(provider: string): AuthStorageChange {
		return this.remove(provider);
	}

	/**
	 * Refresh OAuth token with backend locking to prevent race conditions.
	 * Multiple volt instances may try to refresh simultaneously when tokens expire.
	 */
	private async refreshOAuthTokenWithLock(provider: OAuthProviderInterface): Promise<OAuthCredentials | null> {
		const result = await this.storage.withLockAsync(async (current) => {
			const currentData = this.parseStorageData(current);
			this.data = currentData;

			const cred = currentData[provider.id];
			if (cred?.type !== "oauth") {
				return { result: null };
			}

			if (Date.now() < cred.expires) {
				return { result: cred };
			}

			let refreshed: OAuthCredentials;
			try {
				refreshed = await provider.refreshToken(cred);
			} catch {
				throw new Error(`Failed to refresh OAuth token for ${provider.id}`);
			}

			const merged: AuthStorageData = {
				...currentData,
				[provider.id]: { type: "oauth", ...refreshed },
			};
			this.data = merged;
			return { result: refreshed, next: JSON.stringify(merged, null, 2) };
		});

		return result;
	}

	private async resolveUsableOAuthCredentials(
		provider: OAuthProviderInterface,
	): Promise<OAuthCredentials | undefined> {
		const credential = this.data[provider.id];
		if (credential?.type !== "oauth") {
			return undefined;
		}

		if (Date.now() < credential.expires) {
			return credential;
		}

		try {
			return (await this.refreshOAuthTokenWithLock(provider)) ?? undefined;
		} catch (error) {
			this.recordError(error, "Failed to refresh OAuth token");
			this.reload();
			const updatedCredential = this.data[provider.id];
			return updatedCredential?.type === "oauth" && Date.now() < updatedCredential.expires
				? updatedCredential
				: undefined;
		}
	}

	/**
	 * Get API key for a provider.
	 * Priority:
	 * 1. Runtime override (CLI --api-key)
	 * 2. API key from auth.json
	 * 3. OAuth token from auth.json (auto-refreshed with locking by `options.oauthProvider`)
	 * 4. Environment variable
	 * 5. Fallback resolver (models.json custom providers)
	 */
	async getApiKey(providerId: string, options?: GetApiKeyOptions): Promise<string | undefined> {
		// Runtime override takes highest priority
		const runtimeKey = this.runtimeOverrides.get(providerId);
		if (runtimeKey) {
			return runtimeKey;
		}

		const cred = this.data[providerId];

		if (cred?.type === "api_key") {
			return resolveConfigValue(cred.key, cred.env);
		}

		if (cred?.type === "oauth") {
			const provider = options?.oauthProvider;
			const credentials = provider ? await this.resolveUsableOAuthCredentials(provider) : undefined;
			return provider && credentials ? provider.getApiKey(credentials) : undefined;
		}

		// Fall back to environment variable
		const envKey = getEnvApiKey(providerId);
		if (envKey) return envKey;

		// Fall back to custom resolver (e.g., models.json custom providers)
		if (options?.includeFallback !== false) {
			return this.fallbackResolver?.(providerId) ?? undefined;
		}

		return undefined;
	}

	/**
	 * Fetch normalized subscription usage using stored OAuth credentials only.
	 * Returns undefined when no stored OAuth credential or provider capability exists.
	 */
	async fetchSubscriptionUsage(
		provider: OAuthProviderInterface,
		options: SubscriptionUsageFetchOptions = {},
	): Promise<SubscriptionUsageResult | undefined> {
		const credential = this.data[provider.id];
		if (credential?.type !== "oauth" || !provider.fetchSubscriptionUsage) {
			return undefined;
		}

		const credentials = await this.resolveUsableOAuthCredentials(provider);
		if (!credentials) {
			return {
				status: "error",
				error: { code: "unauthorized", message: "Subscription credentials could not be refreshed." },
			};
		}

		return provider.fetchSubscriptionUsage(credentials, options);
	}
}
