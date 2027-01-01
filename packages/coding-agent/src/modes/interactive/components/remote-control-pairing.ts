import {
	buildInlineRow,
	concatRenderFrames,
	createRenderFrame,
	getCapabilities,
	getCellDimensions,
	HStack,
	Image,
	type ImagePlacement,
	type InlineRowItem,
	isNativeImageAvailable,
	ListWindow,
	type RenderFrame,
	sanitizeText,
	sliceRenderFrame,
	TERMINAL_IMAGE_LIMITS,
	translateRenderFrame,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import type { IrohRemoteAccessPresetName } from "../../../core/remote/iroh/access-grant.ts";
import {
	createIrohRemoteTicketQrCode,
	encodeIrohRemoteTicketQrCodePng,
	formatIrohRemoteTicketQrCode,
	IROH_REMOTE_QR_QUIET_ZONE_MODULES,
	type IrohRemoteTicketQrCode,
} from "../../../core/remote/iroh/qr.ts";
import { getIrohRemotePairingVerificationDetails } from "../../../core/remote/iroh/ticket.ts";
import { theme } from "../../../core/theme/runtime.ts";
import {
	currentSpinnerFrame,
	type DisplayRow,
	expandWrappedRows,
	frameHorizontal,
	makeFooterButton,
	type NoticeTone,
	padFrameToHeight,
	padToWidth,
	renderFooterFrame,
	renderRowListFrame,
	sanitizeTerminalText,
	wrapBorderedFrame,
} from "./dialog-chrome.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import { ACCESS_PRESET_DETAILS, displayWorkspaceName, formatCountdown } from "./remote-control-views.ts";

const WIDE_SPLIT_MIN_WIDTH = 100;
const PAIRING_QR_RESERVED_ROWS = 5;
const PAIRING_WIDE_RESERVED_ROWS = 6;
const PAIRING_QR_MIN_MODULE_PIXELS = 2;
const PAIRING_QR_MAX_MODULE_PIXELS = 4;
const PAIRING_SIDE_DETAIL_MIN_WIDTH = 38;

export interface PairingModalState {
	kind: "pairing";
	workspaceName: string;
	access: IrohRemoteAccessPresetName;
	phase: "starting" | "ticket" | "waiting" | "completed" | "failed";
	ticket?: string;
	relayAccessUnavailable?: string;
	message?: string;
	messageTone?: NoticeTone;
	recoveryBackupPath?: string;
	qrMode: "auto" | "details";
}

interface PairingQrImageLayout {
	qrCode: IrohRemoteTicketQrCode;
	modulePixels: number;
	columns: number;
	rows: number;
	widthPx: number;
	heightPx: number;
}

interface CachedTicketMetadata {
	ticket: string;
	details?: ReturnType<typeof getIrohRemotePairingVerificationDetails>;
	detailsError?: string;
	qrLines?: string[];
	qrError?: string;
	textQrWidth: number;
}

export interface PairingViewCallbacks {
	onCopyTicket(): void;
	onToggleQrMode(): void;
	onOpenRecover(backupPath: string): void;
	onCancel(): void;
	requestRender(): void;
}

export function isPairingTicketActive(modal: PairingModalState): modal is PairingModalState & { ticket: string } {
	return modal.ticket !== undefined && (modal.phase === "ticket" || modal.phase === "waiting");
}

/**
 * Self-contained pairing view & QR image/metadata cache.
 *
 * Derives its interactive action list directly from the current `PairingModalState`
 * so input arriving before a render tick can never execute stale phase closures.
 * Caches ticket verification details and formatted text QR lines once per ticket
 * and validates inline QR capacity purely against cell dimensions and
 * `TERMINAL_IMAGE_LIMITS` without encoding PNGs on spinner ticks.
 */
export class RemotePairingView {
	private readonly listWindow = new ListWindow();
	private readonly narrowActionsWindow = new ListWindow();
	private selectedKey = "pairing-back";
	private manualScroll = false;
	private lastTotalRows = 0;
	private lastPageSize = 1;
	private renderedQrState:
		| {
				ticket: string;
				qrFits: boolean;
				qrVisible: boolean;
		  }
		| undefined;
	private cachedTicketMeta: CachedTicketMetadata | undefined;
	private pairingQrCode: { ticket: string; qrCode: IrohRemoteTicketQrCode } | undefined;
	private pairingQrImage: { key: string; image: Image } | undefined;

	reset(defaultSelectedKey = "pairing-back"): void {
		this.selectedKey = defaultSelectedKey;
		this.manualScroll = false;
		this.listWindow.reset();
		this.narrowActionsWindow.reset();
		this.lastTotalRows = 0;
		this.renderedQrState = undefined;
	}

	setSelectedKey(key: string): void {
		this.selectedKey = key;
		this.manualScroll = false;
	}

	resetScroll(): void {
		this.manualScroll = false;
		this.listWindow.reset();
	}

	dispose(): void {
		this.clearPairingQrImage(true);
		this.lastTotalRows = 0;
		this.renderedQrState = undefined;
	}

	clearPairingQrImage(clearQrCode = false): void {
		this.pairingQrImage?.image.dispose();
		this.pairingQrImage = undefined;
		if (clearQrCode) {
			this.pairingQrCode = undefined;
			this.cachedTicketMeta = undefined;
		}
	}

	moveSelection(delta: number, modal: PairingModalState, callbacks: PairingViewCallbacks): void {
		const actions = this.resolveActions(modal, callbacks);
		if (actions.length === 0) {
			this.scroll(delta);
			return;
		}
		const index = actions.findIndex((row) => row.key === this.selectedKey);
		if (index <= 0 && delta < 0 && this.listWindow.scrollTop > 0) {
			this.scroll(delta * 3);
			return;
		}
		const next = Math.max(0, Math.min(actions.length - 1, (index < 0 ? 0 : index) + delta));
		this.selectedKey = actions[next]!.key!;
		this.manualScroll = false;
	}

	scroll(delta: number): void {
		const maxStart = Math.max(0, this.lastTotalRows - this.lastPageSize);
		if (maxStart <= 0) return;
		this.listWindow.scrollTop = Math.max(0, Math.min(maxStart, this.listWindow.scrollTop + delta));
		this.manualScroll = true;
	}

	pageScroll(direction: -1 | 1): void {
		this.scroll(direction * this.lastPageSize);
	}

	activateSelection(modal: PairingModalState, callbacks: PairingViewCallbacks): void {
		const actions = this.resolveActions(modal, callbacks);
		const match = actions.find((row) => row.key === this.selectedKey) ?? actions[0];
		match?.onPress?.();
	}

	private resolveActions(modal: PairingModalState, callbacks: PairingViewCallbacks): DisplayRow[] {
		const fitState =
			isPairingTicketActive(modal) && this.renderedQrState?.ticket === modal.ticket
				? {
						qrFits: this.renderedQrState.qrFits,
						qrVisible: modal.qrMode === "auto" ? this.renderedQrState.qrVisible : false,
					}
				: { qrFits: false, qrVisible: false };
		return this.buildActionRows(modal, fitState, callbacks);
	}

	private buildActionRows(
		modal: PairingModalState,
		options: { qrFits: boolean; qrVisible: boolean },
		callbacks: PairingViewCallbacks,
	): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const active = isPairingTicketActive(modal);
		if (active) {
			if (!options.qrVisible && options.qrFits) {
				rows.push({
					key: "pairing-show-qr",
					text: "Show pairing QR",
					tone: "text",
					onPress: callbacks.onToggleQrMode,
				});
			}
			const copied = modal.message === "Pairing ticket copied";
			rows.push({
				key: "pairing-copy",
				text: copied ? "Copy pairing ticket (copied)" : "Copy pairing ticket",
				tone: copied ? "success" : "text",
				onPress: callbacks.onCopyTicket,
			});
			if (options.qrVisible) {
				rows.push({
					key: "pairing-verification",
					text: "Show verification details",
					tone: "text",
					onPress: callbacks.onToggleQrMode,
				});
			}
		}
		if (modal.recoveryBackupPath) {
			const backupPath = modal.recoveryBackupPath;
			rows.push({
				key: "pairing-recover",
				text: "Recover previous daemon state…",
				tone: "warning",
				onPress: () => callbacks.onOpenRecover(backupPath),
			});
		}
		rows.push({
			key: "pairing-back",
			text:
				modal.phase === "completed"
					? "Return to overview"
					: modal.phase === "starting"
						? "Back to overview"
						: "Cancel pairing",
			tone: "text",
			onPress: callbacks.onCancel,
		});
		return rows;
	}

	private getTicketMetadata(ticket: string): CachedTicketMetadata {
		if (this.cachedTicketMeta?.ticket === ticket) return this.cachedTicketMeta;
		let details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined;
		let detailsError: string | undefined;
		try {
			details = getIrohRemotePairingVerificationDetails(ticket);
		} catch (error) {
			detailsError = error instanceof Error ? error.message : String(error);
		}

		let qrLines: string[] | undefined;
		let qrError: string | undefined;
		try {
			qrLines = formatIrohRemoteTicketQrCode(ticket)
				.split("\n")
				.filter((line, index, lines) => line.length > 0 || (index > 0 && index < lines.length - 1));
		} catch (error) {
			qrError = error instanceof Error ? error.message : String(error);
		}
		const textQrWidth = (qrLines ?? []).reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
		const meta: CachedTicketMetadata = {
			ticket,
			...(details === undefined ? {} : { details }),
			...(detailsError === undefined ? {} : { detailsError }),
			...(qrLines === undefined ? {} : { qrLines }),
			...(qrError === undefined ? {} : { qrError }),
			textQrWidth,
		};
		this.cachedTicketMeta = meta;
		return meta;
	}

	render(
		width: number,
		height: number,
		tiny: boolean,
		modal: PairingModalState,
		callbacks: PairingViewCallbacks,
	): RenderFrame {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.floor(height));
		const accessLabel = ACCESS_PRESET_DETAILS[modal.access].label;
		const safeWorkspace = displayWorkspaceName(modal.workspaceName);
		const title = `Pair a Phone · ${safeWorkspace} · ${accessLabel}`;
		const activeTicket = isPairingTicketActive(modal) ? modal.ticket : undefined;

		const meta = activeTicket ? this.getTicketMetadata(activeTicket) : undefined;
		const details = meta?.details;
		const detailsError = meta?.detailsError;
		const qrLines = meta?.qrLines;
		const qrError = meta?.qrError;
		const textQrWidth = meta?.textQrWidth ?? 0;
		const textQrHeight = (qrLines?.length ?? 0) + PAIRING_QR_RESERVED_ROWS;
		const textQrFitsNarrow = qrLines !== undefined && textQrHeight <= safeHeight && textQrWidth <= safeWidth;

		const expiryLabel =
			details?.expiresAt !== undefined ? `Expires in ${formatCountdown(details.expiresAt)}` : undefined;
		const spinner = currentSpinnerFrame();
		const phaseText = {
			starting: `${spinner} Creating one-time ticket…`,
			ticket: `${spinner} Ticket ready · scan with Volt on your phone`,
			waiting: `${spinner} Scan with Volt, then compare these values before confirming`,
			completed: "Pairing complete",
			failed: "Pairing failed",
		}[modal.phase];

		if (activeTicket && modal.qrMode === "auto") {
			const wideSplit = this.tryRenderWideSplit(
				safeWidth,
				safeHeight,
				modal,
				activeTicket,
				details,
				detailsError,
				qrLines,
				textQrWidth,
				phaseText,
				expiryLabel,
				callbacks,
			);
			if (wideSplit) return wideSplit;

			const narrowQr = this.tryRenderNarrowQr(
				safeWidth,
				safeHeight,
				modal,
				activeTicket,
				details,
				qrLines,
				textQrWidth,
				textQrFitsNarrow,
				expiryLabel,
				callbacks,
			);
			if (narrowQr) return narrowQr;
		}

		// Not rendering an inline QR: release cached Image without re-encoding anything.
		this.clearPairingQrImage();

		const inlineQrFits =
			activeTicket !== undefined && this.pairingQrImageLayout(activeTicket, safeWidth, safeHeight) !== undefined;
		const qrFits = inlineQrFits || textQrFitsNarrow;
		this.renderedQrState = activeTicket ? { ticket: activeTicket, qrFits, qrVisible: false } : undefined;
		const actionRows = this.buildActionRows(modal, { qrFits, qrVisible: false }, callbacks);
		this.ensureSelection(actionRows);

		const rows: DisplayRow[] = [
			{ text: `PAIR PHONE · ${safeWorkspace} · ${accessLabel}`, tone: "accent" },
			{
				text: phaseText,
				tone: modal.phase === "failed" ? "error" : modal.phase === "completed" ? "success" : "text",
				wrap: true,
			},
		];
		if (modal.message) {
			rows.push({
				text: modal.message,
				tone: modal.messageTone ?? (modal.phase === "failed" ? "error" : "success"),
				wrap: true,
			});
		}
		if (modal.relayAccessUnavailable !== undefined && modal.phase !== "completed") {
			rows.push({
				text: `Relay access not included (${modal.relayAccessUnavailable.replace(/\.$/, "")}). The phone pairs for direct connections and can turn on relay access later.`,
				tone: "warning",
				wrap: true,
			});
		}
		if (activeTicket) {
			rows.push({ text: "" });
			if (details) {
				this.appendVerificationRows(rows, details);
			} else if (detailsError) {
				rows.push({ text: `Verification unavailable: ${detailsError}`, tone: "error", wrap: true });
			}
			rows.push({ text: "" });
			if (!qrFits) {
				if (qrError) {
					rows.push({ text: `QR unavailable: ${qrError}`, tone: "warning", wrap: true });
				} else {
					rows.push({
						text: `QR needs ${textQrWidth} columns × ${textQrHeight} rows; available: ${safeWidth} × ${safeHeight}.`,
						tone: "warning",
						wrap: true,
					});
					rows.push({
						text: "Reduce the terminal font size, or use Copy pairing ticket.",
						tone: "dim",
						wrap: true,
					});
				}
			}
		}
		if (modal.recoveryBackupPath) {
			rows.push({
				text: "A recoverable daemon-state backup is available from before the endpoint failure.",
				tone: "warning",
				wrap: true,
			});
		}
		for (const action of actionRows) rows.push(action);

		const isTiny = tiny || safeWidth < 12 || safeHeight < 5;
		const contentWidth = isTiny ? safeWidth : Math.max(1, safeWidth - 4);
		const footerActions: InlineRowItem[] = [];
		if (activeTicket) {
			footerActions.push(makeFooterButton(primaryKeyText("app.remote.copy"), "Copy ticket", callbacks.onCopyTicket));
			if (qrFits) {
				footerActions.push(
					makeFooterButton(primaryKeyText("app.remote.toggleQr"), "Show QR", callbacks.onToggleQrMode),
				);
			}
		}
		const closeFooterItem = makeFooterButton(
			primaryKeyText("tui.select.cancel"),
			modal.phase === "completed" ? "Overview" : "Cancel",
			callbacks.onCancel,
		);
		const footerFrame = renderFooterFrame(footerActions, closeFooterItem, contentWidth, isTiny);
		const bodyHeight = Math.max(
			1,
			safeHeight - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length),
		);
		const wrappedRows = expandWrappedRows(rows, contentWidth);
		this.lastTotalRows = wrappedRows.length;
		this.lastPageSize = bodyHeight;

		const bodyFrame = renderRowListFrame({
			rows: wrappedRows,
			width: contentWidth,
			height: bodyHeight,
			window: this.listWindow,
			selectedKey: this.selectedKey,
			activePane: true,
			manualScroll: this.manualScroll,
			onRowPress: (row) => {
				if (row.key) this.selectedKey = row.key;
				row.onPress?.();
				callbacks.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.selectedKey) {
					this.selectedKey = row.key;
					callbacks.requestRender();
				}
			},
		});

		return wrapBorderedFrame({
			width: safeWidth,
			height: safeHeight,
			tiny: isTiny,
			title,
			rightLabel: expiryLabel ?? modal.phase,
			rightTone: modal.phase === "failed" ? "error" : modal.phase === "completed" ? "success" : "muted",
			bodyFrame,
			footerFrame,
		});
	}

	private tryRenderWideSplit(
		width: number,
		height: number,
		modal: PairingModalState,
		ticket: string,
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined,
		detailsError: string | undefined,
		qrLines: string[] | undefined,
		textQrWidth: number,
		phaseText: string,
		expiryLabel: string | undefined,
		callbacks: PairingViewCallbacks,
	): RenderFrame | undefined {
		if (width < WIDE_SPLIT_MIN_WIDTH || height < 20) return undefined;
		const bodyHeight = height - PAIRING_WIDE_RESERVED_ROWS;
		if (bodyHeight < 12) return undefined;
		const maxQrPaneWidth = width - 4 - 1 - PAIRING_SIDE_DETAIL_MIN_WIDTH;
		if (maxQrPaneWidth < 18) return undefined;

		let qrPaneWidth = 0;
		let inlineQrFrame: RenderFrame | undefined;
		let inlineCols = 0;
		let inlineRows = 0;
		let useTextQr = false;

		const inlineLayout = this.pairingQrImageLayout(ticket, maxQrPaneWidth, bodyHeight + PAIRING_QR_RESERVED_ROWS);
		if (inlineLayout && inlineLayout.columns + 2 <= maxQrPaneWidth && inlineLayout.rows <= bodyHeight) {
			const candidateWidth = Math.min(maxQrPaneWidth, Math.max(inlineLayout.columns + 4, 24));
			const rendered = this.renderPairingQrImageForLayout(ticket, inlineLayout, candidateWidth);
			if (rendered) {
				inlineQrFrame = rendered.frame;
				inlineCols = rendered.columns;
				inlineRows = rendered.rows;
				qrPaneWidth = candidateWidth;
			}
		}

		if (!inlineQrFrame) {
			this.clearPairingQrImage();
			if (qrLines !== undefined && qrLines.length <= bodyHeight && textQrWidth + 2 <= maxQrPaneWidth) {
				useTextQr = true;
				qrPaneWidth = Math.min(maxQrPaneWidth, textQrWidth + 2);
			} else {
				return undefined;
			}
		}

		this.renderedQrState = { ticket, qrFits: true, qrVisible: true };
		const actionRows = this.buildActionRows(modal, { qrFits: true, qrVisible: true }, callbacks);
		this.ensureSelection(actionRows);

		const detailWidth = width - 2 - qrPaneWidth - 1 - 2;
		const detailRows: DisplayRow[] = [];
		if (modal.message) {
			detailRows.push({ text: modal.message, tone: modal.messageTone ?? "success", wrap: true });
		}
		if (modal.relayAccessUnavailable !== undefined) {
			detailRows.push({
				text: `Relay access not included (${modal.relayAccessUnavailable.replace(/\.$/, "")}). The phone pairs for direct connections and can turn on relay access later.`,
				tone: "warning",
				wrap: true,
			});
		}
		if (details) {
			this.appendVerificationRows(detailRows, details);
		} else if (detailsError) {
			detailRows.push({ text: `Verification unavailable: ${detailsError}`, tone: "error", wrap: true });
		}
		detailRows.push({ text: "" });
		for (const action of actionRows) detailRows.push(action);

		const wrappedDetail = expandWrappedRows(detailRows, detailWidth);
		this.lastTotalRows = wrappedDetail.length;
		this.lastPageSize = bodyHeight;

		const rightFrame = renderRowListFrame({
			rows: wrappedDetail,
			width: detailWidth,
			height: bodyHeight,
			window: this.listWindow,
			selectedKey: this.selectedKey,
			activePane: true,
			manualScroll: this.manualScroll,
			onRowPress: (row) => {
				if (row.key) this.selectedKey = row.key;
				row.onPress?.();
				callbacks.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.selectedKey) {
					this.selectedKey = row.key;
					callbacks.requestRender();
				}
			},
		});

		const border = (text: string) => theme.fg("borderAccent", text);
		const mutedBorder = (text: string) => theme.fg("borderMuted", text);

		// Row 0: top border (strictly above image.top)
		const topRightText = sanitizeTerminalText(expiryLabel ?? "One-time ticket");
		const topRight = ` ${topRightText} ─`;
		const maxTopTitle = Math.max(8, width - 2 - visibleWidth(topRight) - 4);
		const topTitle = `─ ${sanitizeText(truncateToWidth(`Pair a Phone · ${displayWorkspaceName(modal.workspaceName)} · ${ACCESS_PRESET_DETAILS[modal.access].label}`, maxTopTitle, "…"))} `;
		const topGap = Math.max(1, width - 2 - visibleWidth(topTitle) - visibleWidth(topRight));
		const row0 = truncateToWidth(
			`${border("╭")}${border(topTitle)}${border("─".repeat(topGap))}${theme.fg("muted", ` ${topRightText} `)}${border("─╮")}`,
			width,
			"",
		);

		// Row 1: live spinner & status (strictly above image.top so Kitty/Sixel never redraws on tick)
		const row1 = truncateToWidth(
			`${border("│")} ${padToWidth(theme.fg("text", sanitizeTerminalText(phaseText)), width - 4)} ${border("│")}`,
			width,
			"",
		);
		const row2 = truncateToWidth(
			`${border("├")}${mutedBorder("─".repeat(qrPaneWidth))}${mutedBorder("┬")}${mutedBorder("─".repeat(width - 3 - qrPaneWidth))}${border("┤")}`,
			width,
			"",
		);

		// Left column stays static spaces behind inline image so TuiAltScreen.analyzeImageRowChanges uses partialRows.
		const qrRows = inlineQrFrame ? inlineRows : useTextQr && qrLines ? qrLines.length : 0;
		const qrPadTop = qrRows > 0 && bodyHeight > qrRows ? 1 : 0;
		const qrPadLeft = inlineQrFrame
			? Math.max(0, Math.floor((qrPaneWidth - inlineCols) / 2))
			: useTextQr
				? Math.max(0, Math.floor((qrPaneWidth - textQrWidth) / 2))
				: 0;

		const leftPaneLines: string[] = [];
		for (let i = 0; i < bodyHeight; i++) {
			let leftText = " ".repeat(qrPaneWidth);
			if (useTextQr && qrLines) {
				const qrIdx = i - qrPadTop;
				if (qrIdx >= 0 && qrIdx < qrLines.length) {
					const rawQr = qrLines[qrIdx]!;
					const padR = Math.max(0, qrPaneWidth - qrPadLeft - visibleWidth(rawQr));
					leftText = `${" ".repeat(qrPadLeft)}${rawQr}${" ".repeat(padR)}`;
				}
			}
			leftPaneLines.push(leftText);
		}
		const leftImages: ImagePlacement[] = [];
		if (inlineQrFrame) {
			const translated = translateRenderFrame(inlineQrFrame, qrPadTop, qrPadLeft);
			for (const img of translated.images) leftImages.push(img);
		}
		const leftFrame = createRenderFrame(leftPaneLines, leftImages);
		const dividerFrame = createRenderFrame(Array.from({ length: bodyHeight }, () => `${mutedBorder("│")} `));

		const splitStack = new HStack([
			{ component: { invalidate() {}, render: () => leftFrame }, basis: qrPaneWidth, shrink: 0 },
			{ component: { invalidate() {}, render: () => dividerFrame }, basis: 2, shrink: 0 },
			{ component: { invalidate() {}, render: () => rightFrame }, basis: detailWidth, grow: 1 },
		]);
		const innerWidth = qrPaneWidth + 2 + detailWidth;
		const framedBody = frameHorizontal(splitStack.render(innerWidth), innerWidth, width, border, "");

		const footerDivider = createRenderFrame([
			truncateToWidth(
				`${border("├")}${mutedBorder("─".repeat(qrPaneWidth))}${mutedBorder("┴")}${mutedBorder("─".repeat(width - 3 - qrPaneWidth))}${border("┤")}`,
				width,
				"",
			),
		]);
		const footerItems: InlineRowItem[] = [
			makeFooterButton(primaryKeyText("app.remote.copy"), "Copy ticket", callbacks.onCopyTicket),
			makeFooterButton(primaryKeyText("app.remote.toggleQr"), "Full details", callbacks.onToggleQrMode),
			makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel pairing", callbacks.onCancel),
		];
		const footerRow = buildInlineRow(footerItems, width - 4);
		const framedFooter = frameHorizontal(footerRow, width - 4, width, border);
		const bottom = createRenderFrame([
			truncateToWidth(`${border("╰")}${border("─".repeat(width - 2))}${border("╯")}`, width, ""),
		]);

		return sliceRenderFrame(
			concatRenderFrames([createRenderFrame([row0, row1, row2]), framedBody, footerDivider, framedFooter, bottom]),
			0,
			height,
		);
	}

	private tryRenderNarrowQr(
		width: number,
		height: number,
		modal: PairingModalState,
		ticket: string,
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined,
		qrLines: string[] | undefined,
		textQrWidth: number,
		textQrFitsNarrow: boolean,
		expiryLabel: string | undefined,
		callbacks: PairingViewCallbacks,
	): RenderFrame | undefined {
		const inlineLayout = this.pairingQrImageLayout(ticket, width, height);
		const inlineRendered = inlineLayout ? this.renderPairingQrImageForLayout(ticket, inlineLayout, width) : undefined;
		if (!inlineRendered) {
			this.clearPairingQrImage();
			if (!textQrFitsNarrow) return undefined;
		}

		this.renderedQrState = { ticket, qrFits: true, qrVisible: true };
		const safeWorkspace = displayWorkspaceName(modal.workspaceName);
		const titleRow = theme.bold(
			theme.fg("accent", `PAIR QR · ${safeWorkspace} · ${ACCESS_PRESET_DETAILS[modal.access].label}`),
		);
		const statusMeta =
			modal.messageTone === "error" && modal.message
				? `${currentSpinnerFrame()} ${modal.message}${expiryLabel ? ` · ${expiryLabel}` : ""}`
				: `${currentSpinnerFrame()} ${expiryLabel ?? "Scan with Volt"}${modal.relayAccessUnavailable !== undefined ? " · Direct-only" : ""}${details ? ` · ${details.hostFingerprint}` : ""}`;
		const headerLine = truncateToWidth(
			` ${titleRow}  ${theme.fg(modal.messageTone === "error" ? "error" : "muted", sanitizeTerminalText(statusMeta))}`,
			width,
			width > 1 ? "…" : "",
		);

		const actionRows = this.buildActionRows(modal, { qrFits: true, qrVisible: true }, callbacks);
		this.lastTotalRows = actionRows.length;
		this.lastPageSize = actionRows.length;
		this.ensureSelection(actionRows);

		const footerActions: InlineRowItem[] = [
			makeFooterButton(primaryKeyText("app.remote.toggleQr"), "Details", callbacks.onToggleQrMode),
			makeFooterButton(primaryKeyText("app.remote.copy"), "Copy", callbacks.onCopyTicket),
		];
		const closeFooterItem = makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel", callbacks.onCancel);
		const footerFrame = renderFooterFrame(footerActions, closeFooterItem, width, true, " ");

		const bodyHeight = Math.max(0, height - 1 - actionRows.length - 1);
		let qrBlock: RenderFrame;
		if (inlineRendered) {
			const padLeft = Math.max(0, Math.floor((width - inlineRendered.columns) / 2));
			const translated = translateRenderFrame(inlineRendered.frame, 0, padLeft);
			qrBlock = padFrameToHeight(translated, bodyHeight);
		} else {
			const rawLines = qrLines ?? [];
			const padLeft = textQrWidth < width ? Math.floor((width - textQrWidth) / 2) : 0;
			const centered = rawLines.map((line) =>
				truncateToWidth(padLeft > 0 ? `${" ".repeat(padLeft)}${line}` : line, width, ""),
			);
			qrBlock = padFrameToHeight(createRenderFrame(centered), bodyHeight);
		}

		const actionFrame = renderRowListFrame({
			rows: actionRows,
			width,
			height: actionRows.length,
			window: this.narrowActionsWindow,
			selectedKey: this.selectedKey,
			activePane: true,
			manualScroll: false,
			onRowPress: (row) => {
				if (row.key) this.selectedKey = row.key;
				row.onPress?.();
				callbacks.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.selectedKey) {
					this.selectedKey = row.key;
					callbacks.requestRender();
				}
			},
		});

		return sliceRenderFrame(
			concatRenderFrames([createRenderFrame([headerLine]), qrBlock, actionFrame, footerFrame]),
			0,
			height,
		);
	}

	private appendVerificationRows(
		rows: DisplayRow[],
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails>,
	): void {
		const addDetail = (label: string, value: string | string[]): void => {
			rows.push({ text: label, tone: "dim" });
			for (const item of typeof value === "string" ? [value] : value) {
				rows.push({ text: item, tone: "text", wrap: true });
			}
		};
		addDetail("Fingerprint", details.hostFingerprint);
		addDetail("Host ID", details.hostNodeId);
		addDetail("Workspace", details.workspace);
		addDetail("Relay mode", details.relayMode);
		addDetail("HTTPS relay origins", details.relayOrigins.length === 0 ? "none" : details.relayOrigins);
		addDetail(
			"Expires (UTC)",
			details.expiresAt === undefined ? "not specified" : new Date(details.expiresAt).toISOString(),
		);
	}

	private ensureSelection(actions: readonly DisplayRow[]): void {
		if (actions.some((row) => row.key === this.selectedKey)) return;
		this.selectedKey = actions[0]?.key ?? "pairing-back";
	}

	private getPairingQrCode(ticket: string): IrohRemoteTicketQrCode {
		if (this.pairingQrCode?.ticket === ticket) return this.pairingQrCode.qrCode;
		this.clearPairingQrImage(true);
		const qrCode = createIrohRemoteTicketQrCode(ticket);
		this.pairingQrCode = { ticket, qrCode };
		return qrCode;
	}

	private pairingQrImageLayout(
		ticket: string | undefined,
		width: number,
		height: number,
	): PairingQrImageLayout | undefined {
		const protocol = getCapabilities().images;
		if (
			!ticket ||
			(protocol !== "kitty" && protocol !== "sixel") ||
			!isNativeImageAvailable() ||
			width <= 2 ||
			height <= PAIRING_QR_RESERVED_ROWS
		) {
			return undefined;
		}
		let qrCode: IrohRemoteTicketQrCode;
		try {
			qrCode = this.getPairingQrCode(ticket);
		} catch {
			return undefined;
		}
		const cells = getCellDimensions();
		const sideModules = qrCode.size + IROH_REMOTE_QR_QUIET_ZONE_MODULES * 2;
		const availablePx = Math.min((width - 2) * cells.widthPx, (height - PAIRING_QR_RESERVED_ROWS) * cells.heightPx);
		const modulePixels = Math.min(PAIRING_QR_MAX_MODULE_PIXELS, Math.floor(availablePx / sideModules));
		if (modulePixels < PAIRING_QR_MIN_MODULE_PIXELS) return undefined;
		const columns = Math.ceil((sideModules * modulePixels) / cells.widthPx);
		const rows = Math.ceil((sideModules * modulePixels) / cells.heightPx);
		const widthPx = columns * cells.widthPx;
		const heightPx = rows * cells.heightPx;
		if (
			widthPx <= 0 ||
			heightPx <= 0 ||
			widthPx > TERMINAL_IMAGE_LIMITS.maxDecodedDimension ||
			heightPx > TERMINAL_IMAGE_LIMITS.maxDecodedDimension ||
			widthPx * heightPx > TERMINAL_IMAGE_LIMITS.maxDecodedPixels
		) {
			return undefined;
		}
		return { qrCode, modulePixels, columns, rows, widthPx, heightPx };
	}

	private renderPairingQrImageForLayout(
		ticket: string,
		layout: PairingQrImageLayout,
		renderWidth: number,
	): { frame: RenderFrame; columns: number; rows: number } | undefined {
		const { columns, rows, modulePixels, widthPx, heightPx } = layout;
		const imageKey = `${ticket}\0${modulePixels}\0${columns}x${rows}\0${widthPx}x${heightPx}`;
		if (this.pairingQrImage?.key !== imageKey) {
			this.clearPairingQrImage();
			this.pairingQrImage = {
				key: imageKey,
				image: new Image(
					encodeIrohRemoteTicketQrCodePng(layout.qrCode, { modulePixels, widthPx, heightPx }),
					"image/png",
					{ fallbackColor: (value) => theme.fg("muted", value) },
					{ maxWidthCells: columns, maxHeightCells: rows, filename: "pairing-qr.png" },
					{ widthPx, heightPx },
				),
			};
		}
		const imageFrame = this.pairingQrImage.image.render(Math.max(renderWidth, columns + 2));
		const placement = imageFrame.images[0];
		if (!placement) {
			this.clearPairingQrImage();
			return undefined;
		}
		return { frame: imageFrame, columns: placement.columns, rows: placement.rows };
	}
}
