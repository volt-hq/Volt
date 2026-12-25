// The public SDK exposes the terminal directly. Bundled extension hosts load it on first access.
export {
	InteractiveMode,
	type InteractiveModeOptions,
	type TuiSettingsScope,
} from "./modes/interactive/interactive-mode.ts";
export * from "./sdk-exports.ts";
