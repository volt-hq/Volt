import { isAbsolute, relative, resolve } from "node:path";
import {
	type ActionItem,
	buildInlineRow,
	concatRenderFrames,
	createRenderFrame,
	type InlineButton,
	type InlineRowItem,
	type ListWindow,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	mapRenderFrameLines,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	STATE_GLYPHS,
	sanitizeText,
	sliceRenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
	wrapInlineRows,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { getCliCommand } from "../../../config.ts";
import {
	IROH_REMOTE_ACCESS_PRESET_NAMES,
	IROH_REMOTE_ACCESS_PRESETS,
	type IrohRemoteAccessPresetName,
	isIrohRemoteAccessPresetName,
} from "../../../core/remote/iroh/access-grant.ts";
import { DEFAULT_IROH_REMOTE_ALLOW_TOOLS } from "../../../core/remote/iroh/protocol.ts";
import { formatBracketButton } from "../../../core/theme/buttons.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import {
	type ControlClientStatus,
	type ControlKeepAwakeStatus,
	type ControlRelayCredentialStatus,
	type ControlRevokedClientStatus,
	type ControlWorkspaceStatus,
	isRemoteTransportPairingAvailable,
} from "../../../daemon/control-protocol.ts";
import { formatRelayEnvironmentGuidance } from "../../../daemon/relay-access-status.ts";
import {
	describeBlockedWorkspace,
	describeLeftoverRemoteAllowTools,
	formatDeniedPhoneTools,
} from "../../../daemon/remote-tool-status.ts";
import { keyBracketButton, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";
import type { RemoteControlSnapshot, RemoteStatus } from "./remote-control-backend.ts";

const BIDI_OVERRIDE_CHARACTERS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type NoticeTone = "success" | "warning" | "error";
export type RowTone = "text" | "muted" | "dim" | "accent" | "success" | "warning" | "error";

export type SelectedEntity =
	| { kind: "status" }
	| { kind: "device"; clientNodeId: string }
	| { kind: "revoked"; clientNodeId: string }
	| { kind: "workspace"; name: string }
	| { kind: "diagnostics" };

export interface DisplayRow {
	key?: string;
	text: string;
	badge?: string;
	badgeTone?: RowTone;
	wrap?: boolean;
	tone?: RowTone;
	onPress?: () => void;
}

export interface ConfirmDialogSpec {
	title: string;
	tone: RowTone;
	bodyRows: DisplayRow[];
	actions: ActionItem[];
	onConfirm: () => void;
}

/**
 * Single derived capabilities/availability snapshot from `RemoteStatus`.
 * Both input handlers and view builders read from this model so pairing
 * eligibility, `localOnly` filtering, and relay recovery never diverge.
 */
export interface RemoteCapabilities {
	readonly sharedWorkspaces: readonly ControlWorkspaceStatus[];
	readonly currentWorkspace: ControlWorkspaceStatus | undefined;
	readonly transportPairingReady: boolean;
	readonly canPair: boolean;
	readonly pairingDisabledReason: string | undefined;
	readonly needsRelayRecovery: boolean;
}

export const RELAY_CREDENTIAL_DETAILS: Readonly<
	Record<ControlRelayCredentialStatus["state"], { label: string; shortLabel: string; guidance: string; tone: RowTone }>
> = {
	unpaired: {
		label: "Not set up",
		shortLabel: "direct",
		guidance:
			"Phones connect directly. To reach this computer from anywhere, enable relay access from a phone with Volt Pro.",
		tone: "muted",
	},
	pairing: {
		label: "Setup in progress",
		shortLabel: "setup",
		guidance:
			"A pairing or relay setup is waiting for approval. Pairing another phone meanwhile connects it directly; it can turn on relay access later.",
		tone: "warning",
	},
	active: {
		label: "Active",
		shortLabel: "active",
		guidance: "Pair another phone; it does not need its own subscription. Reset only to start a new enrollment.",
		tone: "success",
	},
	expired: {
		label: "Access expired",
		shortLabel: "expired",
		guidance:
			"Relay connections are paused; phones still connect directly. Volt retries automatically; check your connection and subscription, or choose Check relay access now.",
		tone: "warning",
	},
	subscription_inactive: {
		label: "Volt Pro inactive for this computer",
		shortLabel: "paused",
		guidance:
			"Relay connections are paused; phones still connect directly. Open Volt on a phone with an active Volt Pro subscription to renew or relink it. Volt reconnects automatically, or choose Check relay access now to check sooner.",
		tone: "warning",
	},
	revoked: {
		label: "Revoked by the credential service",
		shortLabel: "revoked",
		guidance:
			"Phones still connect directly. Volt stopped retrying. Reset credentials, then pair a phone with an active Volt Pro subscription.",
		tone: "error",
	},
	revocation_pending: {
		label: "Credential reset pending",
		shortLabel: "resetting",
		guidance:
			"Retry the reset when online. Phones still pair and connect directly; new pairings include relay access once the old credentials are revoked.",
		tone: "warning",
	},
};

export const ACCESS_PRESET_DETAILS: Readonly<
	Record<IrohRemoteAccessPresetName, { label: string; description: string }>
> = Object.freeze({
	coding: {
		label: "Coding",
		description: "Coding tools plus conversation and model controls.",
	},
	review: {
		label: "Review",
		description: "Read-only tools plus conversation and model controls.",
	},
	chat: {
		label: "Chat",
		description: "Conversation and model controls without tool access.",
	},
	full: {
		label: "Full access",
		description: "Everything: API keys, log upload, host control, worktrees, and workspaces.",
	},
});

/** Wall-clock spinner frame per `animation-clock.ts` (never counts ticks). */
export function currentSpinnerFrame(): string {
	return LOADER_FRAMES[Math.floor(performance.now() / LOADER_INTERVAL_MS) % LOADER_FRAMES.length]!;
}

/** Strip terminal escape sequences (CSI/OSC/DCS/APC), control chars, and BiDi overrides/marks. */
export function sanitizeTerminalText(text: string): string {
	return sanitizeText(text).replace(BIDI_OVERRIDE_CHARACTERS, "").replace(/\r?\n/g, " ");
}

/** Sanitize a client label first so escape-only labels fall back to `"Unnamed phone"`. */
export function displayClientLabel(label: string | undefined): string {
	return sanitizeTerminalText(label ?? "").trim() || "Unnamed phone";
}

/** Sanitize a workspace name first so escape-only names fall back to `"Unnamed workspace"`. */
export function displayWorkspaceName(name: string | undefined): string {
	return sanitizeTerminalText(name ?? "").trim() || "Unnamed workspace";
}

export function abbreviatedId(value: string, width = 12): string {
	return value.length <= width ? value : `${value.slice(0, Math.max(4, width - 1))}…`;
}

export function formatWorkerClients(clients: { readonly local: number; readonly remote: number }): string {
	return `${clients.local} terminal${clients.local === 1 ? "" : "s"}, ${clients.remote} phone${clients.remote === 1 ? "" : "s"} attached`;
}

export function workspaceForPath(status: RemoteStatus, path: string): ControlWorkspaceStatus | undefined {
	const currentPath = resolve(path);
	return status.workspaces
		.filter((workspace) => {
			const workspacePath = resolve(workspace.path);
			const pathFromWorkspace = relative(workspacePath, currentPath);
			return pathFromWorkspace === "" || (!pathFromWorkspace.startsWith("..") && !isAbsolute(pathFromWorkspace));
		})
		.sort((left, right) => resolve(right.path).length - resolve(left.path).length)[0];
}

export function resolveCurrentWorkspace(
	status: RemoteStatus,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
): ControlWorkspaceStatus | undefined {
	return (
		status.workspaces.find((workspace) => workspace.name === currentWorkspaceName) ??
		workspaceForPath(status, currentWorkspacePath)
	);
}

export function deriveRemoteCapabilities(
	status: RemoteStatus,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
): RemoteCapabilities {
	const sharedWorkspaces = status.workspaces.filter((workspace) => !workspace.localOnly);
	const currentWorkspace = resolveCurrentWorkspace(status, currentWorkspaceName, currentWorkspacePath);
	const transportPairingReady =
		isRemoteTransportPairingAvailable(status.remoteTransport) && status.relayEnvironment?.move !== "restart";
	const canPair = transportPairingReady && sharedWorkspaces.length > 0;
	let pairingDisabledReason: string | undefined;
	if (!transportPairingReady) {
		pairingDisabledReason = `Pairing is disabled until ${status.relayEnvironment?.move === "restart" ? "the daemon restarts" : "phone transport is ready"}.`;
	} else if (sharedWorkspaces.length === 0) {
		pairingDisabledReason =
			status.workspaces.length > 0
				? "Pairing needs a shared workspace (existing workspaces are local-only; register a directory to share it)."
				: "Pairing needs a registered workspace.";
	}
	const needsRelayRecovery =
		status.relayCredential?.state === "expired" || status.relayCredential?.state === "subscription_inactive";
	return {
		sharedWorkspaces,
		currentWorkspace,
		transportPairingReady,
		canPair,
		pairingDisabledReason,
		needsRelayRecovery,
	};
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	const seen = new Set(left);
	if (seen.size !== right.length) return false;
	return right.every((entry) => seen.has(entry));
}

function presetTools(preset: IrohRemoteAccessPresetName): string[] {
	const raw = IROH_REMOTE_ACCESS_PRESETS[preset].allowedTools;
	return raw.length === 0 ? [] : raw.split(",");
}

export function detectClientAccessPreset(client: ControlClientStatus): IrohRemoteAccessPresetName | "custom" {
	for (const name of IROH_REMOTE_ACCESS_PRESET_NAMES) {
		const preset = IROH_REMOTE_ACCESS_PRESETS[name];
		const tracksDefault = preset.allowedTools === DEFAULT_IROH_REMOTE_ALLOW_TOOLS && client.usesDefaultTools;
		if (
			(tracksDefault || sameStringSet(client.allowedTools, presetTools(name))) &&
			sameStringSet(client.rpcGrant.capabilities, preset.capabilities)
		) {
			return name;
		}
	}
	return "custom";
}

function shortCapabilityName(cap: string): string {
	return cap.replace(/\.v\d+$/, "");
}

export function formatPresetDiff(client: ControlClientStatus, target: IrohRemoteAccessPresetName): string {
	const targetTools = presetTools(target);
	const targetCaps = IROH_REMOTE_ACCESS_PRESETS[target].capabilities;
	const currentTools = new Set(client.allowedTools);
	const nextTools = new Set(targetTools);
	const addedTools = targetTools.filter((tool) => !currentTools.has(tool));
	const removedTools = client.allowedTools.filter((tool) => !nextTools.has(tool));
	const currentCaps = new Set(client.rpcGrant.capabilities);
	const nextCaps = new Set(targetCaps);
	const addedCaps = targetCaps.filter((cap) => !currentCaps.has(cap));
	const removedCaps = client.rpcGrant.capabilities.filter((cap) => !nextCaps.has(cap));
	const parts: string[] = [];
	if (addedTools.length > 0) parts.push(`+tools: ${addedTools.join(", ")}`);
	if (removedTools.length > 0) parts.push(`-tools: ${removedTools.join(", ")}`);
	if (addedCaps.length > 0) parts.push(`+capabilities: ${addedCaps.map(shortCapabilityName).join(", ")}`);
	if (removedCaps.length > 0) parts.push(`-capabilities: ${removedCaps.map(shortCapabilityName).join(", ")}`);
	return parts.length === 0 ? "Matches current device grant." : parts.join(" · ");
}

export function formatCountdown(targetMs: number, nowMs = Date.now()): string {
	const remaining = Math.max(0, targetMs - nowMs);
	if (remaining === 0) return "expired";
	const totalSeconds = Math.ceil(remaining / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes >= 60) return formatDuration(remaining, { wholeSeconds: true });
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatKeepAwakeSummary(keepAwake: ControlKeepAwakeStatus): {
	label: string;
	short: string;
	tone: RowTone;
} {
	if (keepAwake.state === "active") {
		return {
			label: `Active${keepAwake.method ? ` (${keepAwake.method})` : ""}`,
			short: "On",
			tone: "success",
		};
	}
	if (keepAwake.state === "degraded") {
		return {
			label: `Degraded${keepAwake.reason ? ` · ${keepAwake.reason}` : ""}`,
			short: "Degraded",
			tone: "warning",
		};
	}
	return { label: "Disabled", short: "Off", tone: "muted" };
}

export function entityKey(entity: SelectedEntity): string {
	if (entity.kind === "device") return `entity:device:${entity.clientNodeId}`;
	if (entity.kind === "revoked") return `entity:revoked:${entity.clientNodeId}`;
	if (entity.kind === "workspace") return `entity:workspace:${entity.name}`;
	return `entity:${entity.kind}`;
}

export function padToWidth(styled: string, width: number): string {
	const currentWidth = visibleWidth(styled);
	if (currentWidth <= width) {
		return currentWidth === width ? styled : `${styled}${" ".repeat(width - currentWidth)}`;
	}
	const fitted = truncateToWidth(styled, width, "");
	const gap = Math.max(0, width - visibleWidth(fitted));
	return gap === 0 ? fitted : `${fitted}${" ".repeat(gap)}`;
}

export function makeFooterButton(key: string, label: string, onPress: () => void): InlineRowItem {
	const text = key ? keyBracketButton(key, label) : formatBracketButton(theme, label);
	return {
		text,
		hoverStyle: pillHoverStyle,
		onPress,
	};
}

/**
 * Render a multi-button footer row (1 row when `singleRow` is true, up to 2 wrapped
 * rows otherwise) while guaranteeing `closeItem` (`Close` / `Back` / `Cancel` / `Overview`)
 * is promoted first whenever `normalOrder` would clip or drop it.
 */
export function renderFooterFrame(
	actionItems: readonly InlineRowItem[],
	closeItem: InlineRowItem,
	width: number,
	singleRow: boolean,
	prefix?: string,
): RenderFrame {
	const normalOrder = [...actionItems, closeItem];
	const rowOptions = prefix === undefined ? undefined : { prefix };
	if (singleRow) {
		const prefixCols = prefix ? visibleWidth(prefix) : 0;
		const totalCols =
			prefixCols + normalOrder.reduce((sum, item, idx) => sum + (idx > 0 ? 2 : 0) + visibleWidth(item.text), 0);
		return totalCols <= width
			? buildInlineRow(normalOrder, width, rowOptions)
			: buildInlineRow([closeItem, ...actionItems], width, rowOptions);
	}
	const wrapped = wrapInlineRows(normalOrder, width, rowOptions);
	if (wrapped.lines.length <= 2) return wrapped;
	return sliceRenderFrame(wrapInlineRows([closeItem, ...actionItems], width, rowOptions), 0, 2);
}

export function statusSummaryBadge(status: RemoteStatus, compact = false): { text: string; tone: RowTone } {
	const relay = status.relayCredential;
	const stateLabel =
		status.remoteTransport?.state !== "ready"
			? (status.remoteTransport?.state ?? "unavailable")
			: relay
				? compact
					? RELAY_CREDENTIAL_DETAILS[relay.state].shortLabel
					: RELAY_CREDENTIAL_DETAILS[relay.state].label
				: "Ready";
	const tone: RowTone =
		status.remoteTransport?.state !== "ready"
			? "warning"
			: relay && relay.state !== "active"
				? RELAY_CREDENTIAL_DETAILS[relay.state].tone
				: "muted";
	return {
		text: `${stateLabel} · ${status.phoneConnections} phone${status.phoneConnections === 1 ? "" : "s"}`,
		tone,
	};
}

export function detailPaneTitle(status: RemoteStatus, entity: SelectedEntity): string {
	if (entity.kind === "status") return "Status & Relay";
	if (entity.kind === "diagnostics") return "Diagnostics · Policy & Workers";
	if (entity.kind === "device") {
		const client = status.clients.find((c) => c.clientNodeId === entity.clientNodeId);
		return `Paired Device · ${displayClientLabel(client?.label)}`;
	}
	if (entity.kind === "revoked") {
		const client = status.revokedClients.find((c) => c.clientNodeId === entity.clientNodeId);
		return `Revoked Device · ${displayClientLabel(client?.label)}`;
	}
	return `Workspace · ${displayWorkspaceName(entity.name)}`;
}

export function expandWrappedRows(rows: readonly DisplayRow[], width: number): DisplayRow[] {
	const wrapWidth = Math.max(1, width - 2);
	const expanded: DisplayRow[] = [];
	for (const row of rows) {
		if (!row.wrap) {
			expanded.push(row);
			continue;
		}
		const safeText = sanitizeTerminalText(row.text);
		const wrapped = wrapTextWithAnsi(safeText, wrapWidth);
		for (let index = 0; index < wrapped.length; index++) {
			expanded.push({
				...row,
				...(index === 0 ? {} : { key: undefined, onPress: undefined, badge: undefined }),
				text: wrapped[index]!,
			});
		}
	}
	return expanded;
}

export function renderDisplayRow(
	row: DisplayRow,
	width: number,
	selected: boolean,
	activePane: boolean,
	maxBadgeSpan?: number,
): string {
	if (width <= 0) return "";
	if (row.text === "" && !row.badge) return "";
	const marker = width < 4 ? "" : row.key ? (selected ? (activePane ? "› " : "▸ ") : "  ") : "  ";
	const safeText = sanitizeTerminalText(row.text);
	const color: RowTone = selected && !activePane ? "accent" : (row.tone ?? "text");
	let content: string;
	if (row.badge && width >= 18) {
		const span = maxBadgeSpan !== undefined ? Math.min(width, maxBadgeSpan) : width;
		const safeBadge = sanitizeTerminalText(row.badge);
		const maxBadgeCols = Math.max(4, Math.floor(span * 0.42));
		const fittedBadge = sanitizeText(truncateToWidth(safeBadge, maxBadgeCols, "…"));
		const badgeWidth = visibleWidth(fittedBadge);
		const maxLeft = Math.max(1, span - badgeWidth - 1);
		const leftFitted = sanitizeText(truncateToWidth(`${marker}${safeText}`, maxLeft, "…"));
		const gap = Math.max(1, span - visibleWidth(leftFitted) - badgeWidth);
		const leftStyled = theme.fg(color, leftFitted);
		const badgeStyled = theme.fg(row.badgeTone ?? "muted", fittedBadge);
		content = `${leftStyled}${" ".repeat(gap)}${badgeStyled}`;
	} else {
		const fitted = sanitizeText(truncateToWidth(`${marker}${safeText}`, width, width > 1 ? "…" : ""));
		content = theme.fg(color, fitted);
	}
	if (selected && activePane) {
		return theme.bg("selectedBg", padToWidth(content, width));
	}
	return visibleWidth(content) <= width ? content : truncateToWidth(content, width, "");
}

/** Render a non-interactive static list of `DisplayRow`s without allocating a `ListWindow`. */
export function renderStaticRowsFrame(rows: readonly DisplayRow[], width: number): RenderFrame {
	return createRenderFrame(rows.map((row) => renderDisplayRow(row, width, false, false)));
}

/**
 * Render a scrollable list of `DisplayRow`s using `ListWindow`, attaching full-width
 * clickable `InlineButton`s for interactive rows. `onHover` is only attached when
 * `activePane` is true so inactive panes display declarative `hoverStyle` highlights
 * via `alt-screen-pointer` without stealing focus on passive hover.
 */
export function renderRowListFrame(options: {
	rows: readonly DisplayRow[];
	width: number;
	height: number;
	window: ListWindow;
	selectedKey: string;
	activePane: boolean;
	manualScroll: boolean;
	maxBadgeSpan?: number;
	onRowPress: (row: DisplayRow) => void;
	onRowHover?: (row: DisplayRow) => void;
}): RenderFrame {
	const { rows, width, height, window, selectedKey, activePane, manualScroll, maxBadgeSpan, onRowPress, onRowHover } =
		options;
	if (height <= 0 || width <= 0) return createRenderFrame([]);
	const selectedIdx = rows.findIndex((row) => row.key !== undefined && row.key === selectedKey);
	const range = window.fit(rows.length, height, manualScroll ? -1 : selectedIdx);

	const lines: string[] = [];
	const buttons: InlineButton[] = [];
	for (let i = 0; i < height; i++) {
		const row = rows[range.start + i];
		if (!row) {
			lines.push("");
			continue;
		}
		const isSelected = row.key !== undefined && row.key === selectedKey;
		lines.push(renderDisplayRow(row, width, isSelected, activePane, maxBadgeSpan));
		if (row.onPress) {
			buttons.push({
				x: 0,
				y: i,
				width,
				hoverStyle: isSelected && activePane ? (text) => text : (text) => theme.bg("selectedBg", text),
				onPress: () => onRowPress(row),
				...(activePane && onRowHover ? { onHover: () => onRowHover(row) } : {}),
			});
		}
	}
	const frame = createRenderFrame(lines);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

/**
 * Frame a body `RenderFrame` and footer `RenderFrame` inside a rounded border (or
 * borderless compact chrome in tiny mode) using `prefixRenderFrame`, `concatRenderFrames`,
 * and `sliceRenderFrame` so every `InlineButton` and `ImagePlacement` translates and clips
 * automatically without manual coordinate math, and no line ever exceeds `width` or `height`.
 */
export function wrapBorderedFrame(options: {
	width: number;
	height: number;
	tiny: boolean;
	title: string;
	rightLabel: string;
	rightTone: RowTone;
	dividerColumn?: number;
	bodyFrame: RenderFrame;
	footerFrame: RenderFrame;
}): RenderFrame {
	const safeWidth = Math.max(1, Math.floor(options.width));
	const safeHeight = Math.max(1, Math.floor(options.height));
	const { tiny, title, rightLabel, rightTone, dividerColumn, bodyFrame, footerFrame } = options;
	const safeTitle = sanitizeTerminalText(title);
	const safeRight = sanitizeTerminalText(rightLabel);

	if (tiny || safeWidth < 12 || safeHeight < 5) {
		const maxRight = safeWidth >= 16 ? Math.max(0, Math.floor(safeWidth * 0.45)) : 0;
		const fittedRight = safeRight && maxRight > 0 ? sanitizeText(truncateToWidth(safeRight, maxRight, "…")) : "";
		const maxTitle = Math.max(1, safeWidth - (fittedRight ? visibleWidth(fittedRight) + 1 : 0));
		const fittedTitle = sanitizeText(truncateToWidth(safeTitle, maxTitle, safeWidth > 1 ? "…" : ""));
		const rawHeader = fittedRight
			? `${theme.bold(theme.fg("accent", fittedTitle))} ${theme.fg(rightTone, fittedRight)}`
			: theme.bold(theme.fg("accent", fittedTitle));
		const headerFrame = createRenderFrame([truncateToWidth(rawHeader, safeWidth, "")]);
		if (safeHeight === 1) return headerFrame;

		const clampedFooter = mapRenderFrameLines(
			sliceRenderFrame(footerFrame, 0, Math.min(footerFrame.lines.length, safeHeight - 1)),
			(line) => truncateToWidth(line, safeWidth, ""),
		);
		const bodyHeight = Math.max(0, safeHeight - 1 - clampedFooter.lines.length);
		const clampedBody =
			bodyHeight > 0
				? mapRenderFrameLines(padFrameToHeight(sliceRenderFrame(bodyFrame, 0, bodyHeight), bodyHeight), (line) =>
						truncateToWidth(line, safeWidth, ""),
					)
				: createRenderFrame([]);
		return sliceRenderFrame(concatRenderFrames([headerFrame, clampedBody, clampedFooter]), 0, safeHeight);
	}

	const contentWidth = Math.max(1, safeWidth - 4);
	const border = (text: string) => theme.fg("borderAccent", text);

	// Top border: fit rightBadge first, then title, so the closing `─╮` corner is never clipped.
	const maxBadge = Math.max(0, Math.floor((safeWidth - 10) * 0.5));
	const fittedBadge = safeRight ? sanitizeText(truncateToWidth(safeRight, maxBadge, "…")) : "";
	const badgePart = fittedBadge ? ` ${fittedBadge} ` : "";
	const badgeTailWidth = visibleWidth(badgePart) + (badgePart ? 1 : 0);
	const maxTitle = Math.max(4, safeWidth - 6 - badgeTailWidth);
	const leftTitle = `─ ${sanitizeText(truncateToWidth(safeTitle, maxTitle, "…"))} `;
	const leftTitleWidth = visibleWidth(leftTitle);
	const hasTopJunction =
		dividerColumn !== undefined &&
		dividerColumn > 1 + leftTitleWidth &&
		dividerColumn < safeWidth - 1 - badgeTailWidth;
	const topMiddle = hasTopJunction
		? `${border("─".repeat(dividerColumn - 1 - leftTitleWidth))}${border("┬")}${border("─".repeat(Math.max(0, safeWidth - dividerColumn - 2 - badgeTailWidth)))}`
		: border("─".repeat(Math.max(1, safeWidth - 2 - leftTitleWidth - badgeTailWidth)));
	const topLine = truncateToWidth(
		`${border("╭")}${border(leftTitle)}${topMiddle}${badgePart ? `${theme.fg(rightTone, badgePart)}${border("─")}` : ""}${border("╮")}`,
		safeWidth,
		"",
	);

	const bodyHeight = Math.max(1, safeHeight - 3 - footerFrame.lines.length);
	const paddedBody = padFrameToHeight(sliceRenderFrame(bodyFrame, 0, bodyHeight), bodyHeight);
	const framedBody = frameHorizontal(paddedBody, contentWidth, safeWidth, border);
	const hasBottomJunction = dividerColumn !== undefined && dividerColumn >= 1 && dividerColumn <= safeWidth - 2;
	const dividerLine = hasBottomJunction
		? `${border("├")}${border("─".repeat(dividerColumn - 1))}${border("┴")}${border("─".repeat(safeWidth - 2 - dividerColumn))}${border("┤")}`
		: `${border("├")}${border("─".repeat(safeWidth - 2))}${border("┤")}`;
	const divider = createRenderFrame([truncateToWidth(dividerLine, safeWidth, "")]);
	const framedFooter = frameHorizontal(footerFrame, contentWidth, safeWidth, border);
	const bottom = createRenderFrame([
		truncateToWidth(`${border("╰")}${border("─".repeat(safeWidth - 2))}${border("╯")}`, safeWidth, ""),
	]);

	return sliceRenderFrame(
		concatRenderFrames([createRenderFrame([topLine]), framedBody, divider, framedFooter, bottom]),
		0,
		safeHeight,
	);
}

export function frameHorizontal(
	frame: RenderFrame,
	contentWidth: number,
	outerWidth: number,
	border: (text: string) => string,
	leftPadding = " ",
): RenderFrame {
	const prefixed = prefixRenderFrame(frame, `${border("│")}${leftPadding}`);
	return mapRenderFrameLines(prefixed, (line) =>
		truncateToWidth(`${padToWidth(line, 1 + leftPadding.length + contentWidth)} ${border("│")}`, outerWidth, ""),
	);
}

export function padFrameToHeight(frame: RenderFrame, targetHeight: number): RenderFrame {
	if (targetHeight <= 0) return createRenderFrame([]);
	if (frame.lines.length >= targetHeight) return sliceRenderFrame(frame, 0, targetHeight);
	return padRenderFrameRows(frame, 0, targetHeight - frame.lines.length);
}

// ============================================================================
// Rail & Entity Detail Builders
// ============================================================================

export function buildRailRows(
	status: RemoteStatus,
	width: number,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
	onSelectEntity: (entity: SelectedEntity) => void,
): DisplayRow[] {
	const rows: DisplayRow[] = [];
	const relay = status.relayCredential;
	const statusBadge =
		status.remoteTransport?.state !== "ready"
			? { text: status.remoteTransport?.state ?? "offline", tone: "warning" as RowTone }
			: relay
				? {
						text: RELAY_CREDENTIAL_DETAILS[relay.state].shortLabel,
						tone: RELAY_CREDENTIAL_DETAILS[relay.state].tone,
					}
				: status.remoteTransport.relayConnection === "connected"
					? { text: "connected", tone: "success" as RowTone }
					: { text: "ready", tone: "success" as RowTone };

	const statusGlyph =
		statusBadge.tone === "error"
			? STATE_GLYPHS.failed
			: statusBadge.tone === "warning"
				? STATE_GLYPHS.pending
				: STATE_GLYPHS.done;

	rows.push({ text: "OVERVIEW", tone: "accent" });
	rows.push({
		key: entityKey({ kind: "status" }),
		text: `${statusGlyph} Status & Relay`,
		badge: statusBadge.text,
		badgeTone: statusBadge.tone,
		tone: statusBadge.tone === "error" ? "error" : statusBadge.tone === "warning" ? "warning" : "text",
		onPress: () => onSelectEntity({ kind: "status" }),
	});

	rows.push({ text: "" });
	rows.push({ text: `PAIRED DEVICES (${status.clients.length})`, tone: "accent" });
	if (status.clients.length === 0) {
		rows.push({ text: "  No paired devices", tone: "muted" });
	} else {
		const labelCounts = new Map<string, number>();
		for (const client of status.clients) {
			const base = displayClientLabel(client.label);
			labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
		}
		for (const client of status.clients) {
			const preset = detectClientAccessPreset(client);
			const presetLabel = preset === "custom" ? "Custom" : ACCESS_PRESET_DETAILS[preset].label;
			const base = displayClientLabel(client.label);
			const displayLabel = (labelCounts.get(base) ?? 0) > 1 ? `${base} · ${client.clientNodeId.slice(0, 4)}` : base;
			rows.push({
				key: entityKey({ kind: "device", clientNodeId: client.clientNodeId }),
				text: `${STATE_GLYPHS.done} ${displayLabel}`,
				badge: presetLabel,
				badgeTone: preset === "full" ? "warning" : "muted",
				tone: "text",
				onPress: () => onSelectEntity({ kind: "device", clientNodeId: client.clientNodeId }),
			});
		}
	}

	if (status.revokedClients.length > 0) {
		rows.push({ text: "" });
		rows.push({ text: `REVOKED (${status.revokedClients.length})`, tone: "accent" });
		const revokedLabelCounts = new Map<string, number>();
		for (const client of status.revokedClients) {
			const base = displayClientLabel(client.label);
			revokedLabelCounts.set(base, (revokedLabelCounts.get(base) ?? 0) + 1);
		}
		for (const client of status.revokedClients) {
			const approved = client.rePairApprovedAtMs !== undefined;
			const base = displayClientLabel(client.label);
			const displayLabel =
				(revokedLabelCounts.get(base) ?? 0) > 1 ? `${base} · ${client.clientNodeId.slice(0, 4)}` : base;
			rows.push({
				key: entityKey({ kind: "revoked", clientNodeId: client.clientNodeId }),
				text: `${approved ? STATE_GLYPHS.done : STATE_GLYPHS.failed} ${displayLabel}`,
				badge: approved ? "re-pair" : "revoked",
				badgeTone: approved ? "success" : "warning",
				tone: approved ? "success" : "warning",
				onPress: () => onSelectEntity({ kind: "revoked", clientNodeId: client.clientNodeId }),
			});
		}
	}

	const currentWorkspace = resolveCurrentWorkspace(status, currentWorkspaceName, currentWorkspacePath);
	rows.push({ text: "" });
	rows.push({ text: `WORKSPACES (${status.workspaces.length})`, tone: "accent" });
	if (status.workspaces.length === 0) {
		rows.push({ text: "  No workspaces", tone: "muted" });
	} else {
		for (const workspace of status.workspaces) {
			const isCurrent = workspace.name === currentWorkspace?.name;
			const badge = workspace.toolsBlocked
				? { text: "blocked", tone: "warning" as RowTone }
				: workspace.localOnly
					? { text: "local", tone: "muted" as RowTone }
					: isCurrent
						? { text: "Current", tone: "accent" as RowTone }
						: undefined;
			const glyph = workspace.toolsBlocked
				? STATE_GLYPHS.pending
				: isCurrent
					? STATE_GLYPHS.active
					: STATE_GLYPHS.skipped;
			rows.push({
				key: entityKey({ kind: "workspace", name: workspace.name }),
				text: `${glyph} ${displayWorkspaceName(workspace.name)}`,
				...(badge ? { badge: badge.text, badgeTone: badge.tone } : {}),
				tone: workspace.toolsBlocked ? "warning" : isCurrent ? "accent" : "text",
				onPress: () => onSelectEntity({ kind: "workspace", name: workspace.name }),
			});
		}
	}

	rows.push({ text: "" });
	rows.push({ text: "DIAGNOSTICS", tone: "accent" });
	const hasPolicyWarning =
		status.remotePolicy.toolsBlockedBy.length > 0 || status.workspaces.some((w) => w.toolsBlocked);
	rows.push({
		key: entityKey({ kind: "diagnostics" }),
		text: `${hasPolicyWarning ? STATE_GLYPHS.pending : STATE_GLYPHS.done} Policy & Workers (${status.workers.length})`,
		badge: width >= 30 ? (hasPolicyWarning ? "warning" : `${status.workers.length}`) : undefined,
		badgeTone: hasPolicyWarning ? "warning" : "muted",
		tone: hasPolicyWarning ? "warning" : "text",
		onPress: () => onSelectEntity({ kind: "diagnostics" }),
	});

	return rows;
}

export function describeCurrentDirRegistration(
	status: RemoteStatus,
	currentPath: string,
): { actionLabel?: string; hint?: string } {
	const resolvedCurrent = resolve(currentPath);
	const exact = status.workspaces.find((workspace) => relative(resolve(workspace.path), resolvedCurrent) === "");
	if (exact) {
		if (exact.localOnly) {
			return {
				actionLabel: "Register current directory",
				hint: `Promote local-only workspace ${exact.name} so paired phones can reach it.`,
			};
		}
		return { hint: `Current directory is already registered as ${exact.name}.` };
	}
	const enclosing = workspaceForPath(status, currentPath);
	if (enclosing) {
		return {
			actionLabel: "Register current directory",
			hint: `Inside ${enclosing.name}; registers ${currentPath} as its own workspace.`,
		};
	}
	return { actionLabel: "Register current directory", hint: currentPath };
}

export interface DetailActionCallbacks {
	onCheckRelay(): void;
	onOpenPairing(): void;
	onToggleKeepAwake(): void;
	onRegisterCurrent(): void;
	onOpenCredentialReset(): void;
	onRefresh(): void;
	onApplyPreset(clientNodeId: string, preset: IrohRemoteAccessPresetName): void;
	onOpenFullAccessConfirm(clientNodeId: string): void;
	onOpenRevoke(clientNodeId: string): void;
	onOpenRepair(clientNodeId: string): void;
	onOpenUnregister(workspaceName: string): void;
}

export function buildStatusDetailRows(
	status: RemoteStatus,
	width: number,
	currentSessionId: string | undefined,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
	callbacks: DetailActionCallbacks,
): DisplayRow[] {
	const rows: DisplayRow[] = [];
	const capabilities = deriveRemoteCapabilities(status, currentWorkspaceName, currentWorkspacePath);
	const relayCredential = status.relayCredential;
	const relayEnvironment = status.relayEnvironment;
	const relayEnvironmentGuidance = relayEnvironment && formatRelayEnvironmentGuidance(relayEnvironment);
	const relayDetails = relayCredential === undefined ? undefined : RELAY_CREDENTIAL_DETAILS[relayCredential.state];

	if (
		relayDetails &&
		(capabilities.needsRelayRecovery ||
			relayCredential?.state === "revoked" ||
			relayCredential?.state === "revocation_pending")
	) {
		rows.push({ text: `! RELAY ACCESS · ${relayDetails.label}`, tone: relayDetails.tone, wrap: true });
		rows.push({ text: relayDetails.guidance, tone: "muted", wrap: true });
		if (capabilities.needsRelayRecovery) {
			rows.push({
				text:
					relayCredential?.nextRefreshAt === undefined
						? "Checking relay access now"
						: `Next automatic check in ${formatDuration(Math.max(0, relayCredential.nextRefreshAt - Date.now()), { wholeSeconds: true })}`,
				tone: "muted",
				wrap: true,
			});
		}
		rows.push({ text: "" });
	}

	rows.push({ text: "CONNECTION & TRANSPORT", tone: "accent" });
	rows.push({
		text: `voltd ${status.version} · pid ${status.pid} · up ${formatDuration(Math.max(0, Date.now() - status.startedAtMs), { wholeSeconds: true })}`,
		tone: "text",
	});
	const relayLink = status.remoteTransport?.relayConnection
		? ` · home relay ${status.remoteTransport.relayConnection}`
		: "";
	rows.push({
		text: `${relayCredential ? "Daemon endpoint" : "Phone transport"}: ${status.remoteTransport?.state ?? "unavailable"}${status.remoteTransport?.wrapperVersion ? ` · wrapper ${status.remoteTransport.wrapperVersion}` : ""}${status.remoteTransport?.reasonCode ? ` · ${status.remoteTransport.reasonCode}` : ""}${relayLink}`,
		tone: status.remoteTransport?.state === "ready" ? "success" : "warning",
		wrap: true,
	});
	if (status.remoteTransport?.message) {
		rows.push({ text: status.remoteTransport.message, tone: "warning", wrap: true });
	}
	if (relayEnvironment) {
		rows.push({ text: `Relay environment: ${relayEnvironment.inUse}`, tone: "text" });
	}
	if (relayEnvironmentGuidance) {
		rows.push({ text: relayEnvironmentGuidance, tone: "warning", wrap: true });
	}
	if (
		relayDetails &&
		!capabilities.needsRelayRecovery &&
		relayCredential?.state !== "revoked" &&
		relayCredential?.state !== "revocation_pending"
	) {
		rows.push({ text: `Relay access: ${relayDetails.label}`, tone: relayDetails.tone, wrap: true });
		rows.push({ text: relayDetails.guidance, tone: "muted", wrap: true });
	}
	rows.push({
		text: `${status.phoneConnections} attached phone${status.phoneConnections === 1 ? "" : "s"} · ${status.clients.length} paired device${status.clients.length === 1 ? "" : "s"} · ${status.revokedClients.length} revoked`,
		tone: status.phoneConnections > 0 ? "success" : "muted",
	});

	const currentWorker =
		currentSessionId === undefined
			? undefined
			: status.workers.find((worker) => worker.sessionIds.includes(currentSessionId));
	const sessionClients = currentWorker?.sessionClients;
	const attachments =
		sessionClients && sessionClients.sessionId === currentSessionId
			? formatWorkerClients(sessionClients)
			: "attachment counts unavailable";
	rows.push({
		text: currentWorker
			? `This conversation: worker pid ${currentWorker.pid} · ${currentWorker.state} · ${attachments}`
			: "This conversation: no worker reported by the daemon",
		tone: currentWorker ? "text" : "muted",
		wrap: true,
	});

	const keepAwake = formatKeepAwakeSummary(status.keepAwake);
	rows.push({ text: "" });
	rows.push({ text: "KEEP-AWAKE", tone: "accent" });
	rows.push({ text: `Host sleep prevention: ${keepAwake.label}`, tone: keepAwake.tone, wrap: true });

	rows.push({ text: "" });
	rows.push({ text: "ACTIONS", tone: "accent" });
	const keyBadge = (id: Parameters<typeof primaryKeyText>[0]) => {
		if (width < 48) return undefined;
		const key = primaryKeyText(id);
		return key || undefined;
	};
	if (capabilities.needsRelayRecovery) {
		rows.push({
			key: "check-relay-access",
			text: "Check relay access now",
			badge: keyBadge("app.remote.checkRelay"),
			badgeTone: "dim",
			tone: "warning",
			onPress: callbacks.onCheckRelay,
		});
	}
	if (!capabilities.canPair) {
		rows.push({
			text: capabilities.pairingDisabledReason ?? "Pairing is currently unavailable.",
			tone: "warning",
			wrap: true,
		});
	} else {
		rows.push({
			key: "pair",
			text: "Pair a phone",
			badge: keyBadge("app.remote.pair"),
			badgeTone: "dim",
			tone: "text",
			onPress: callbacks.onOpenPairing,
		});
	}

	rows.push({
		key: "toggle-keep-awake",
		text: status.keepAwake.enabled ? "Turn off keep-awake" : "Turn on keep-awake",
		badge: keyBadge("app.remote.keepAwake"),
		badgeTone: "dim",
		tone: "text",
		onPress: callbacks.onToggleKeepAwake,
	});

	const registration = describeCurrentDirRegistration(status, currentWorkspacePath);
	if (registration.actionLabel) {
		rows.push({
			key: "register-current",
			text: registration.actionLabel,
			tone: "text",
			onPress: callbacks.onRegisterCurrent,
		});
		if (registration.hint) rows.push({ text: `  ${registration.hint}`, tone: "dim", wrap: true });
	} else if (registration.hint) {
		rows.push({ text: registration.hint, tone: "dim", wrap: true });
	}

	if (relayCredential !== undefined && relayCredential.state !== "unpaired") {
		rows.push({
			key: "reset-credential",
			text:
				relayCredential.state === "revocation_pending"
					? "Retry credential reset and pair again…"
					: "Reset credentials and pair again…",
			tone: "warning",
			onPress: callbacks.onOpenCredentialReset,
		});
	}

	rows.push({
		key: "refresh",
		text: "Refresh status",
		badge: keyBadge("app.remote.refresh"),
		badgeTone: "dim",
		tone: "text",
		onPress: callbacks.onRefresh,
	});

	return rows;
}

export function buildDeviceDetailRows(
	status: RemoteStatus,
	client: ControlClientStatus,
	width: number,
	detailSelectedKey: string,
	callbacks: DetailActionCallbacks,
): DisplayRow[] {
	const rows: DisplayRow[] = [];
	const currentPreset = detectClientAccessPreset(client);
	const label = displayClientLabel(client.label);

	rows.push({
		text: `Paired Device · ${label}`,
		badge: `rev ${client.rpcGrant.revision}`,
		badgeTone: "muted",
		tone: "accent",
	});
	rows.push({ text: `Node ID: ${client.clientNodeId}`, tone: "dim", wrap: true });
	rows.push({
		text: `Paired ${formatDuration(Math.max(0, Date.now() - client.pairedAtMs), { wholeSeconds: true })} ago · last seen ${formatDuration(Math.max(0, Date.now() - (client.lastSeenAtMs ?? client.pairedAtMs)), { wholeSeconds: true })} ago`,
		tone: "muted",
		wrap: true,
	});
	rows.push({
		text: `Tools: ${client.allowedTools.join(", ") || "none"}${client.usesDefaultTools ? " (default)" : ""}`,
		tone: "text",
		wrap: true,
	});
	rows.push({
		text: `Capabilities (${client.rpcGrant.capabilities.length}): ${client.rpcGrant.capabilities.join(", ") || "none"}`,
		tone: "dim",
		wrap: true,
	});

	if (status.remotePolicy.toolsBlockedBy.length > 0) {
		rows.push({
			text: "Host policy blocks all phone tools until leftover remote.allowTools settings are removed (see Diagnostics).",
			tone: "warning",
			wrap: true,
		});
	}
	if (status.remotePolicy.denyTools.length > 0) {
		rows.push({
			text: `Host policy denies: ${formatDeniedPhoneTools(status.remotePolicy.denyTools)}`,
			tone: "warning",
			wrap: true,
		});
	}

	rows.push({ text: "" });
	rows.push({
		text: "ACCESS PRESET",
		badge: currentPreset === "custom" ? "Custom grant" : ACCESS_PRESET_DETAILS[currentPreset].label,
		badgeTone: currentPreset === "full" ? "warning" : "success",
		tone: "accent",
	});

	for (const presetName of IROH_REMOTE_ACCESS_PRESET_NAMES) {
		const details = ACCESS_PRESET_DETAILS[presetName];
		const isSaved = currentPreset === presetName;
		rows.push({
			key: `preset:${presetName}`,
			text: `${isSaved ? "(●)" : "( )"} ${details.label}`,
			badge: isSaved ? "saved" : presetName === "full" ? "full" : undefined,
			badgeTone: isSaved ? "success" : "warning",
			tone: presetName === "full" ? "warning" : "text",
			onPress: () => {
				if (isSaved) return;
				if (presetName === "full") callbacks.onOpenFullAccessConfirm(client.clientNodeId);
				else callbacks.onApplyPreset(client.clientNodeId, presetName);
			},
		});
		rows.push({ text: `    ${details.description}`, tone: "dim", wrap: true });
	}

	// Render ACTIONS above PREVIEW so hovering across presets or onto `Revoke device…`
	// never changes the Y position of any interactive row.
	rows.push({ text: "" });
	rows.push({ text: "ACTIONS", tone: "accent" });
	const revokeKey = width >= 48 ? primaryKeyText("app.remote.revoke") || undefined : undefined;
	rows.push({
		key: `revoke-open:${client.clientNodeId}`,
		text: "Revoke device…",
		badge: revokeKey,
		badgeTone: "dim",
		tone: "error",
		onPress: () => callbacks.onOpenRevoke(client.clientNodeId),
	});

	if (detailSelectedKey.startsWith("preset:")) {
		const target = detailSelectedKey.slice("preset:".length);
		if (isIrohRemoteAccessPresetName(target)) {
			rows.push({ text: "" });
			rows.push({ text: `PREVIEW (${ACCESS_PRESET_DETAILS[target].label})`, tone: "accent" });
			rows.push({ text: formatPresetDiff(client, target), tone: "muted", wrap: true });
		}
	}

	return rows;
}

export function buildRevokedDetailRows(
	status: RemoteStatus,
	client: ControlRevokedClientStatus,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
	callbacks: DetailActionCallbacks,
): DisplayRow[] {
	const approved = client.rePairApprovedAtMs !== undefined;
	const capabilities = deriveRemoteCapabilities(status, currentWorkspaceName, currentWorkspacePath);
	const rows: DisplayRow[] = [
		{
			text: displayClientLabel(client.label),
			badge: approved ? "Re-pair approved" : "Revoked",
			badgeTone: approved ? "success" : "warning",
			tone: approved ? "success" : "warning",
		},
		{ text: `Node ID: ${client.clientNodeId}`, tone: "dim", wrap: true },
		{
			text: `Revoked ${formatDuration(Math.max(0, Date.now() - client.revokedAtMs), { wholeSeconds: true })} ago`,
			tone: "muted",
		},
		{ text: "" },
	];
	if (approved) {
		rows.push({ text: "Re-pair approved · scan a fresh QR", tone: "success", wrap: true });
		rows.push({
			text: "The device stays revoked until it completes fresh pairing with a new ticket.",
			tone: "muted",
			wrap: true,
		});
		rows.push({ text: "" });
		if (!capabilities.canPair) {
			rows.push({
				text: capabilities.pairingDisabledReason ?? "Pairing is currently unavailable.",
				tone: "warning",
				wrap: true,
			});
		} else {
			rows.push({
				key: "pair",
				text: "Pair a phone",
				tone: "text",
				onPress: callbacks.onOpenPairing,
			});
		}
	} else {
		rows.push({
			text: "This revoked identity is blocked from pairing until you explicitly allow one fresh ticket.",
			tone: "muted",
			wrap: true,
		});
		rows.push({ text: "" });
		rows.push({
			key: `approve-repair-open:${client.clientNodeId}`,
			text: "Allow device to re-pair…",
			tone: "warning",
			onPress: () => callbacks.onOpenRepair(client.clientNodeId),
		});
	}
	return rows;
}

export function buildWorkspaceDetailRows(
	status: RemoteStatus,
	workspace: ControlWorkspaceStatus,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
	callbacks: DetailActionCallbacks,
): DisplayRow[] {
	const currentWorkspace = resolveCurrentWorkspace(status, currentWorkspaceName, currentWorkspacePath);
	const isCurrent = workspace.name === currentWorkspace?.name;
	const workspaceWorkers = status.workers.filter((worker) => worker.workspaceName === workspace.name);
	const rows: DisplayRow[] = [
		{
			text: `Workspace · ${displayWorkspaceName(workspace.name)}`,
			badge: workspace.toolsBlocked
				? "tools blocked"
				: workspace.localOnly
					? "local-only"
					: isCurrent
						? "Current"
						: "shared",
			badgeTone: workspace.toolsBlocked
				? "warning"
				: workspace.localOnly
					? "muted"
					: isCurrent
						? "accent"
						: "success",
			tone: isCurrent ? "accent" : "text",
		},
		{ text: workspace.path, tone: "dim", wrap: true },
		{ text: "" },
	];

	if (workspace.localOnly) {
		rows.push({
			text: "Local-only: paired phones cannot see or reach this workspace unless it is explicitly registered or named in a device grant.",
			tone: "muted",
			wrap: true,
		});
	}
	if (workspace.toolsBlocked) {
		rows.push({ text: describeBlockedWorkspace(workspace.name), tone: "warning", wrap: true });
	}

	rows.push({ text: `WORKERS (${workspaceWorkers.length})`, tone: "accent" });
	if (workspaceWorkers.length === 0) {
		rows.push({ text: "No active workers in this workspace.", tone: "muted" });
	} else {
		for (const worker of workspaceWorkers) {
			rows.push({
				text: `pid ${worker.pid} · ${worker.state} · opened by ${worker.origin} · ${formatWorkerClients(worker.clients)}`,
				tone: "text",
				wrap: true,
			});
		}
	}

	rows.push({ text: "" });
	rows.push({ text: "ACTIONS", tone: "accent" });
	const registration = describeCurrentDirRegistration(status, currentWorkspacePath);
	if (registration.actionLabel) {
		rows.push({
			key: "register-current",
			text: registration.actionLabel,
			tone: "text",
			onPress: callbacks.onRegisterCurrent,
		});
	}
	rows.push({
		key: `unregister-open:${workspace.name}`,
		text: "Unregister workspace…",
		tone: "warning",
		onPress: () => callbacks.onOpenUnregister(workspace.name),
	});

	return rows;
}

export function buildDiagnosticsDetailRows(
	status: RemoteStatus,
	width: number,
	currentSessionId: string | undefined,
	currentWorkspaceName: string | undefined,
	currentWorkspacePath: string,
	callbacks: DetailActionCallbacks,
): DisplayRow[] {
	const remotePolicy = status.remotePolicy;
	const currentWorkspace = resolveCurrentWorkspace(status, currentWorkspaceName, currentWorkspacePath);
	const currentWorker =
		currentSessionId === undefined
			? undefined
			: status.workers.find((worker) => worker.sessionIds.includes(currentSessionId));

	const rows: DisplayRow[] = [
		{ text: "HEADLESS POLICY", tone: "accent" },
		{
			text: `Tools: ${remotePolicy.toolsBlockedBy.length > 0 || currentWorkspace?.toolsBlocked ? "none" : "per-device grant"}`,
			tone: "text",
		},
	];
	if (remotePolicy.denyTools.length > 0) {
		rows.push({ text: `Denied: ${formatDeniedPhoneTools(remotePolicy.denyTools)}`, tone: "text", wrap: true });
	}
	for (const path of remotePolicy.toolsBlockedBy) {
		rows.push({ text: describeLeftoverRemoteAllowTools(path), tone: "warning", wrap: true });
	}
	rows.push({
		text: `Detached runtime retention: ${formatDuration(remotePolicy.detachedRuntimeTtlMs, { wholeSeconds: true })}`,
		tone: "text",
	});

	for (const blocked of status.workspaces.filter((w) => w.toolsBlocked)) {
		rows.push({ text: describeBlockedWorkspace(blocked.name), tone: "warning", wrap: true });
	}

	rows.push({ text: "" });
	rows.push({ text: "DAEMON", tone: "accent" });
	rows.push({
		text: `voltd ${status.version} · proto ${status.protocolVersion} · pid ${status.pid} · env ${status.environment.source}`,
		tone: "text",
		wrap: true,
	});
	if (status.environment.reason) {
		rows.push({ text: `Environment: ${status.environment.reason}`, tone: "dim", wrap: true });
	}

	rows.push({ text: "" });
	rows.push({ text: "WORKERS", tone: "accent" });
	if (status.workers.length === 0) {
		rows.push({ text: "No conversation workers.", tone: "muted" });
	} else {
		for (const worker of status.workers) {
			const isCurrent = worker === currentWorker;
			const sessions = worker.sessionIds.map((id) => abbreviatedId(id, width < 60 ? 10 : 18)).join(", ");
			rows.push({
				text: `${isCurrent ? "Current · " : ""}${displayWorkspaceName(worker.workspaceName)}/${sessions} · pid ${worker.pid} · ${worker.state} · opened by ${worker.origin} · ${formatWorkerClients(worker.clients)}`,
				tone: isCurrent ? "accent" : "text",
				wrap: true,
			});
			if (worker.logPath) rows.push({ text: `  log: ${worker.logPath}`, tone: "dim", wrap: true });
		}
	}

	rows.push({ text: "" });
	rows.push({
		key: "refresh",
		text: "Refresh status",
		tone: "text",
		onPress: callbacks.onRefresh,
	});

	return rows;
}

// ============================================================================
// Offline & Confirmation Dialog Builders (for ActionBar)
// ============================================================================

export function buildOfflineRows(
	snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
	callbacks: { onStart(): void; onOpenRegenerate(): void; onRefresh(): void },
): DisplayRow[] {
	const rows: DisplayRow[] = [
		{ text: "DAEMON", tone: "accent" },
		{ text: `voltd is ${snapshot.state}`, tone: "warning" },
	];
	if (snapshot.error) rows.push({ text: snapshot.error, tone: "error", wrap: true });
	rows.push({ text: "" });
	if (snapshot.invalidState) {
		rows.push({
			text: "Regeneration backs up the invalid file and starts empty state; every phone must pair again.",
			tone: "warning",
			wrap: true,
		});
		rows.push({
			key: "regenerate-state",
			text: "Regenerate daemon state…",
			tone: "warning",
			onPress: callbacks.onOpenRegenerate,
		});
	} else {
		rows.push({ key: "start", text: "Start daemon", tone: "text", onPress: callbacks.onStart });
	}
	rows.push({ key: "refresh", text: "Refresh status", tone: "text", onPress: callbacks.onRefresh });
	return rows;
}

export function buildConfirmRegenerateSpec(
	snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
	onConfirm: () => void,
): ConfirmDialogSpec {
	return {
		title: "Regenerate Daemon State",
		tone: "warning",
		bodyRows: [
			{ text: "REGENERATE DAEMON STATE", tone: "warning" },
			{ text: snapshot.invalidState?.path ?? "Unknown state file", tone: "dim", wrap: true },
			{ text: "" },
			{ text: "The invalid file will be kept as a timestamped backup.", tone: "text", wrap: true },
			{ text: "The daemon starts with empty state and a new Iroh identity.", tone: "text", wrap: true },
			{ text: "Every paired phone must pair again.", tone: "warning", wrap: true },
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm regenerate state", token: "warning" },
		],
		onConfirm,
	};
}

export function buildConfirmRevokeSpec(
	status: RemoteStatus,
	clientNodeId: string,
	onConfirm: () => void,
): ConfirmDialogSpec {
	const client = status.clients.find((c) => c.clientNodeId === clientNodeId);
	return {
		title: "Revoke Device",
		tone: "error",
		bodyRows: [
			{ text: "REVOKE DEVICE", tone: "error" },
			{ text: displayClientLabel(client?.label), tone: "text" },
			{ text: clientNodeId, tone: "dim", wrap: true },
			{ text: "" },
			{ text: "This immediately closes the device's active remote connections.", tone: "warning", wrap: true },
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm revoke", token: "error" },
		],
		onConfirm,
	};
}

export function buildConfirmRepairSpec(
	status: RemoteStatus,
	clientNodeId: string,
	onConfirm: () => void,
): ConfirmDialogSpec {
	const client = status.revokedClients.find((c) => c.clientNodeId === clientNodeId);
	return {
		title: "Allow Re-pair",
		tone: "warning",
		bodyRows: [
			{ text: "ALLOW DEVICE TO RE-PAIR", tone: "warning" },
			{ text: displayClientLabel(client?.label), tone: "text" },
			{ text: clientNodeId, tone: "dim", wrap: true },
			{ text: "" },
			{ text: "This identity may use one fresh pairing ticket after approval.", tone: "warning", wrap: true },
			{ text: "The device remains revoked until fresh pairing succeeds.", tone: "muted", wrap: true },
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm allow re-pair", token: "warning" },
		],
		onConfirm,
	};
}

export function buildConfirmFullAccessSpec(
	status: RemoteStatus,
	clientNodeId: string,
	onConfirm: () => void,
): ConfirmDialogSpec {
	const client = status.clients.find((c) => c.clientNodeId === clientNodeId);
	return {
		title: "Grant Full Access",
		tone: "warning",
		bodyRows: [
			{ text: "GRANT FULL ACCESS", tone: "warning" },
			{ text: displayClientLabel(client?.label), tone: "text" },
			{ text: clientNodeId, tone: "dim", wrap: true },
			{ text: "" },
			{
				text: "Full access permits API key/integration changes, log upload, host control, worktrees, and workspaces.",
				tone: "warning",
				wrap: true,
			},
			...(client ? [{ text: formatPresetDiff(client, "full"), tone: "muted" as RowTone, wrap: true }] : []),
			{ text: "Active streams for this device will reconnect under the new grant.", tone: "muted", wrap: true },
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm Full access", token: "warning" },
		],
		onConfirm,
	};
}

export function buildConfirmUnregisterSpec(
	status: RemoteStatus,
	workspaceName: string,
	onConfirm: () => void,
): ConfirmDialogSpec {
	const workspace = status.workspaces.find((w) => w.name === workspaceName);
	return {
		title: "Unregister Workspace",
		tone: "warning",
		bodyRows: [
			{ text: "UNREGISTER WORKSPACE", tone: "warning" },
			{ text: displayWorkspaceName(workspaceName), tone: "text" },
			...(workspace ? [{ text: workspace.path, tone: "dim" as RowTone, wrap: true }] : []),
			{ text: "" },
			{
				text: "Active phone connections to this workspace lose authority immediately. Local files and git checkouts are not deleted.",
				tone: "warning",
				wrap: true,
			},
			{
				text: "Refused automatically while daemon-managed worktrees exist in this workspace.",
				tone: "muted",
				wrap: true,
			},
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm unregister workspace", token: "warning" },
		],
		onConfirm,
	};
}

export function buildConfirmRecoverSpec(backupPath: string, onConfirm: () => void): ConfirmDialogSpec {
	return {
		title: "Recover Daemon State",
		tone: "warning",
		bodyRows: [
			{ text: "RECOVER PREVIOUS DAEMON STATE", tone: "warning" },
			{ text: backupPath, tone: "dim", wrap: true },
			{ text: "" },
			{ text: "The current daemon will stop and its state will be backed up.", tone: "text", wrap: true },
			{
				text: "The backup's identity, paired devices, workspaces, and settings will be restored.",
				tone: "text",
				wrap: true,
			},
		],
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: "Confirm recover and restart", token: "warning" },
		],
		onConfirm,
	};
}

export function buildConfirmCredentialResetSpec(
	status: RemoteStatus,
	error: string | undefined,
	onConfirm: () => void,
): ConfirmDialogSpec {
	const { relayCredential, relayEnvironment } = status;
	const moves = relayEnvironment?.move === "reset";
	const action = error || relayCredential?.state === "revocation_pending" ? "Retry reset" : "Reset credentials";
	const rows: DisplayRow[] = [{ text: "RESET RELAY CREDENTIALS", tone: "warning" }];
	if (error) rows.push({ text: error, tone: "error", wrap: true });
	rows.push(
		{
			text: "Use this to start a new subscription enrollment, not to renew your existing subscription.",
			tone: "text",
			wrap: true,
		},
		{
			text: "This revokes relay credentials for this computer and all its phones, and cancels pending pairing codes.",
			tone: "warning",
			wrap: true,
		},
		{
			text: "Your computer identity, workspaces, worktrees, and conversations stay unchanged.",
			tone: "text",
			wrap: true,
		},
		{
			text: "Existing device permissions and direct connections are NOT revoked. Revoke old phones separately under Paired devices.",
			tone: "warning",
			wrap: true,
		},
		{
			text: moves
				? `After reset, a daemon restart is needed to move to ${relayEnvironment.setting}: run \`${getCliCommand()} daemon restart\`, then pair using a phone with an active Volt Pro subscription.`
				: "After reset, pair using a phone with an active Volt Pro subscription. No daemon restart is needed.",
			tone: "text",
			wrap: true,
		},
	);
	return {
		title: "Reset Relay Credentials",
		tone: "warning",
		bodyRows: rows,
		actions: [
			{ id: "cancel", label: "Cancel" },
			{ id: "confirm", label: moves ? action : `${action} and pair again`, token: "warning" },
		],
		onConfirm,
	};
}
