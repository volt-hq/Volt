import type { DefaultPackageManager } from "../core/package-manager.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { type StoreScopeTarget, storeReviewSource } from "./targets.ts";

/** Keep the settings that own the write, even if the TUI changes conversations during a prompt. */
export interface StoreContext {
	cwd: string;
	packageManager: DefaultPackageManager;
	settingsManager: SettingsManager;
	warn(message: string): void;
}

/** Only flush determines persistence. Pending diagnostics can predate this operation. */
export async function flushStoreSettings(store: StoreContext, installed?: StoreScopeTarget): Promise<void> {
	let failure: unknown;
	try {
		await store.settingsManager.flush();
	} catch (error) {
		failure = error;
		if (installed) {
			const source = storeReviewSource(installed.source, store.cwd);
			const path = store.packageManager.getInstalledPath(source, installed.scope);
			if (path) store.warn(`Package was installed at ${path}, but settings persistence failed.`);
		}
		throw error;
	} finally {
		for (const { scope, error } of store.settingsManager.drainErrors()) {
			// The command's error handler reports the rejection itself.
			if (error !== failure) store.warn(`${scope} settings: ${error.message}`);
		}
	}
}
