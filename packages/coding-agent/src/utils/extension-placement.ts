/** Metadata-only placement. The daemon must never import the extension loader. */
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type ExtensionPlacement = "empty" | "thread" | "process";

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function metadata(path: string): Record<string, unknown> | undefined {
	try {
		if (!statSync(path).isFile()) throw new Error("Expected a metadata file");
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid metadata");
		return value as Record<string, unknown>;
	} catch (error) {
		if (missing(error)) return undefined;
		throw error;
	}
}

/** A TS entry is a candidate only. Compilation and admission belong to the conversation host. */
function threadPackage(root: string): boolean {
	const pkg = metadata(join(root, "package.json"));
	const manifest = pkg?.volt as { entry?: unknown } | undefined;
	if (typeof manifest?.entry === "string") {
		return (
			(pkg?.voltExtensionHost === "worker-thread" && /\.[cm]?js$/.test(manifest.entry)) ||
			((pkg?.voltExtensionHost === undefined || pkg.voltExtensionHost === "worker-thread") &&
				manifest.entry.endsWith(".ts"))
		);
	}
	return false;
}

/**
 * A conservative hint for automatic discovery. Explicit sources, configured packages and
 * profile overrides need full resolution. Only inspect directories already authorized for reading.
 */
export function extensionPlacement(base: string): ExtensionPlacement {
	try {
		const settings = metadata(join(base, "settings.json"));
		if (
			settings &&
			[settings, ...Object.values(settings.profiles ?? {})].some(
				(value) =>
					!value ||
					typeof value !== "object" ||
					["packages", "extensionPaths"].some((name) => {
						const list: unknown = (value as Record<string, unknown>)[name];
						return list !== undefined && (!Array.isArray(list) || list.length > 0);
					}),
			)
		)
			return "process";
		const dir = join(base, "extensions");
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if (missing(error)) return "empty";
			throw error;
		}
		if (threadPackage(dir)) return "thread";
		let placement: ExtensionPlacement = "empty";
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			if (entry.isDirectory()) {
				const path = join(dir, entry.name);
				if (!threadPackage(path) && !readdirSync(path).includes("index.ts")) return "process";
			} else if (!entry.isFile() || !entry.name.endsWith(".ts")) return "process";
			placement = "thread";
		}
		return placement;
	} catch {
		return "process";
	}
}
