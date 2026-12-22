import { fileURLToPath } from "node:url";
import { setWindowsNpmShims } from "./windows-npm-shims.ts";

// Invoked explicitly by the Windows installer, the user, or a previously managed self-update.
const [action, prefix] = process.argv.slice(2);
try {
	if (process.platform !== "win32" || (action !== "enable" && action !== "disable") || !prefix) {
		throw new Error("Expected enable or disable and the global Windows npm prefix.");
	}
	setWindowsNpmShims(prefix, fileURLToPath(import.meta.url), action === "enable");
} catch (error) {
	console.error("Volt could not configure the npm launchers.", error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
