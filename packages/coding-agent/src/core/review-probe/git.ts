// Capture still needs the user's fetch credentials. Never inherit a different repository or object view.
export const GIT_VIEW_OVERRIDE =
	/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|REPLACE_REF_BASE|NAMESPACE|GRAFT_FILE|SHALLOW_FILE)$/i;

// Disabling replacements alone does not stop Git from reading info/grafts added after preflight.
export const PROBE_HISTORY_ENV = {
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_GRAFT_FILE: "/dev/null",
	// Git warns even for the null device. Don't spend the bounded stderr budget on advice.
	GIT_ADVICE: "0",
} as const;

export function probeCaptureEnvironment(overrides?: Record<string, string>): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (GIT_VIEW_OVERRIDE.test(key)) delete env[key];
	return { ...env, ...overrides, ...PROBE_HISTORY_ENV };
}
