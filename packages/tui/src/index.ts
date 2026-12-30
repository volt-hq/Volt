// Core TUI interfaces and classes

// The clock of everything that moves while Volt works
export { ANIMATION_INTERVAL_MS, onAnimationTick } from "./animation-clock.ts";
// Autocomplete support
export {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	type SlashCommand,
} from "./autocomplete.ts";
// Components
export { ActionBar, type ActionBarProps, type ActionItem } from "./components/action-bar.ts";
export { Box } from "./components/box.ts";
export { CancellableLoader } from "./components/cancellable-loader.ts";
export { Card, type CardBadge, type CardProps, type CardSection } from "./components/card.ts";
export { type DiffLine, type DiffLineKind, DiffView, type DiffViewProps } from "./components/diff-view.ts";
export { Editor, type EditorOptions, type EditorTheme } from "./components/editor.ts";
export {
	type BooleanFormField,
	type EnumFormField,
	type EnumFormOption,
	Form,
	type FormErrors,
	type FormField,
	type FormProps,
	type FormValue,
	type FormValues,
	type IntegerFormField,
	type StringFormField,
} from "./components/form.ts";
export { HStack } from "./components/h-stack.ts";
export { Image, type ImageOptions, type ImageTheme } from "./components/image.ts";
export { Input } from "./components/input.ts";
export { LOADER_FRAMES, LOADER_INTERVAL_MS, Loader, type LoaderIndicatorOptions } from "./components/loader.ts";
export { type DefaultTextStyle, Markdown, type MarkdownOptions, type MarkdownTheme } from "./components/markdown.ts";
export { type MultiSelectItem, MultiSelectList, type MultiSelectListProps } from "./components/multi-select-list.ts";
export {
	type Notification,
	type NotificationLevel,
	NotificationStack,
	type NotificationStackOptions,
	type NotificationStackProps,
} from "./components/notification-stack.ts";
export {
	ProgressBar,
	type ProgressBarProps,
	type ProgressStep,
	type ProgressStepStatus,
	StepProgress,
	type StepProgressProps,
} from "./components/progress.ts";
export { ScrollView, type ScrollViewOptions } from "./components/scroll-view.ts";
export {
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type SelectListTruncatePrimaryContext,
} from "./components/select-list.ts";
export { type SettingItem, SettingsList, type SettingsListTheme } from "./components/settings-list.ts";
export { Spacer } from "./components/spacer.ts";
export { PROGRESS_GLYPHS, STATE_GLYPH_WIDTH, STATE_GLYPHS } from "./components/state-glyphs.ts";
export { Table, type TableColumn, type TableProps } from "./components/table.ts";
export { type TabItem, Tabs, type TabsProps } from "./components/tabs.ts";
export { TerminalOutput, type TerminalOutputProps } from "./components/terminal-output.ts";
export { Text } from "./components/text.ts";
export { type TreeItem, TreeView, type TreeViewProps } from "./components/tree-view.ts";
export { TruncatedText } from "./components/truncated-text.ts";
export {
	type StackChild,
	type StackEntry,
	type StackEntryOptions,
	type StackOptions,
	VStack,
} from "./components/v-stack.ts";
export { VirtualList, type VirtualListOptions, type VirtualListRow } from "./components/virtual-list.ts";
// Editor component interface (for custom editors)
export type { EditorComponent } from "./editor-component.ts";
// Focus groups and Tab traversal
export {
	type FocusDirection,
	FocusGroup,
	type FocusGroupChildOptions,
	type FocusGroupOptions,
	type FocusScope,
	isFocusScope,
} from "./focus.ts";
// Fuzzy matching
export { type FuzzyMatch, fuzzyFilter, fuzzyMatch } from "./fuzzy.ts";
// Immutable frame-bound inline button registrations
export {
	getInlineButtons,
	type InlineButton,
	inlineButtonAt,
	inlineButtonsEqual,
	type PlacedInlineButton,
	withInlineButtons,
} from "./inline-buttons.ts";
export {
	buildInlineRow,
	buildSplitInlineRow,
	type InlineRowItem,
	type InlineRowOptions,
	type InlineRowSeparator,
	type SplitInlineRowOptions,
	wrapInlineRows,
} from "./inline-row.ts";
// Keybindings
export {
	getKeybindings,
	type Keybinding,
	type KeybindingConflict,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type Keybindings,
	type KeybindingsConfig,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "./keybindings.ts";
// Keyboard input handling
export {
	decodeKittyPrintable,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	Key,
	type KeyEventType,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "./keys.ts";
export type {
	LayoutButtonsProvider,
	LayoutViewport,
	ListRowInfo,
	ListViewport,
	Scrollable,
	ScrollViewScrollbar,
	ScrollViewScrollToOptions,
} from "./layout-node.ts";
export { ListWindow } from "./list-window.ts";
// Program resume reports (OSC 7577)
export { type ProgramResume, type ProgramResumeReport, programResumeSequence } from "./program-resume.ts";
// Program status reports (OSC 7501)
export { type ProgramStatus, type ProgramStatusBlockedKind, programStatusSequence } from "./program-status.ts";
// Declarative spec-to-component reconciler
export {
	type ViewNode,
	type ViewNodeDefinition,
	type ViewNodeOfType,
	ViewReconciler,
	ViewRegistry,
} from "./reconciler.ts";
// Explicit component render frames and composition helpers
export {
	concatRenderFrames,
	createRenderFrame,
	type ImagePlacement,
	type ImagePlacementRenderOptions,
	imagePlacementListsEqual,
	imagePlacementsEqual,
	mapRenderFrameLines,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	sliceRenderFrame,
	spliceRenderFrameRows,
	translateRenderFrame,
} from "./render-frame.ts";
// Input buffering for batch splitting
export { StdinBuffer, type StdinBufferEventMap, type StdinBufferOptions } from "./stdin-buffer.ts";
// Semantic tokens and theme-resolved styled text
export {
	PLAIN_SEMANTIC_THEME,
	renderStyledText,
	type SemanticEmphasis,
	type SemanticTheme,
	type SemanticToken,
	type StyledSpan,
	type StyledText,
	sanitizeText,
	styledTextToPlain,
	styledTextWidth,
	truncateStyledText,
	wrapStyledText,
} from "./styled-text.ts";
// Terminal interface and implementations
export {
	buildNotificationSequence,
	detectNotificationProtocol,
	isInsideTerminalMultiplexer,
	type NotificationProtocol,
	ProcessTerminal,
	parseFocusEvent,
	sanitizeNotificationText,
	type Terminal,
	type TerminalFocusState,
} from "./terminal.ts";
// Terminal colors
export {
	parseOsc11BackgroundColor,
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
} from "./terminal-colors.ts";
export { withTerminalContext } from "./terminal-context.ts";
// Terminal image support
export {
	allocateImageId,
	type CellDimensions,
	calculateImageCellSize,
	calculateImageRows,
	clearPreparedImages,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	detectCapabilities,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	getImageRenderGeneration,
	getPreparedImageStats,
	getTerminalBackgroundColor,
	hyperlink,
	type ImageCellSize,
	type ImageDimensions,
	type ImageProtocol,
	type ImageQuality,
	imageFallback,
	isNativeImageAvailable,
	isSixelSupportedByDA1,
	type PreparedTerminalImage,
	prepareTerminalImageHandle,
	probeImageBytes,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	setTerminalBackgroundColor,
	TERMINAL_IMAGE_LIMITS,
	type TerminalCapabilities,
} from "./terminal-image.ts";
// Progress state (OSC 9;4)
export { type TerminalProgress, terminalProgressSequence } from "./terminal-progress.ts";
export {
	type Component,
	Container,
	CURSOR_MARKER,
	type Focusable,
	isFocusable,
	isViewportTUI,
	type MouseEvent,
	type MouseWheelEvent,
	type OverlayAnchor,
	type OverlayHandle,
	type OverlayMargin,
	type OverlayOptions,
	type OverlayUnfocusOptions,
	type RenderSuspensionLease,
	type SizeValue,
	type TUI,
	TuiBase,
	type TuiInputListener,
	type TuiInputListenerResult,
	type TuiMode,
	type TuiRenderMetrics,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
export { TuiAltScreen, type TuiAltScreenOptions } from "./tui-alt-screen.ts";
export {
	type ScrollbackCommit,
	type ScrollbackSource,
	TuiMainScreen,
	type TuiMainScreenRenderState,
} from "./tui-main-screen.ts";
// Utilities
export { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./utils.ts";
// Working directory reports (OSC 7, OSC 9;9)
export {
	readsConEmuWorkingDirectory,
	type WorkingDirectoryContext,
	workingDirectorySequence,
} from "./working-directory.ts";
