import {
	ActionBar,
	buildInlineRow,
	concatRenderFrames,
	createRenderFrame,
	getInlineButtons,
	getKeybindings,
	HStack,
	type InlineRowItem,
	ListWindow,
	type MouseWheelEvent,
	type RenderFrame,
	type SelectList,
	sliceRenderFrame,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { TUI_SEMANTIC_THEME } from "../ui-node/semantic-theme.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import type { RemoteControlSnapshot, RemoteStatus } from "./remote-control-backend.ts";
import {
	buildDeviceDetailRows,
	buildDiagnosticsDetailRows,
	buildOfflineRows,
	buildRailRows,
	buildRevokedDetailRows,
	buildStatusDetailRows,
	buildWorkspaceDetailRows,
	type ConfirmDialogSpec,
	currentSpinnerFrame,
	type DetailActionCallbacks,
	type DisplayRow,
	deriveRemoteCapabilities,
	detailPaneTitle,
	detectClientAccessPreset,
	entityKey,
	expandWrappedRows,
	formatKeepAwakeSummary,
	makeFooterButton,
	type NoticeTone,
	RELAY_CREDENTIAL_DETAILS,
	renderFooterFrame,
	renderRowListFrame,
	renderStaticRowsFrame,
	type SelectedEntity,
	statusSummaryBadge,
	wrapBorderedFrame,
} from "./remote-control-views.ts";

const WIDE_SPLIT_MIN_WIDTH = 100;
const RAIL_WIDTH = 34;

// ============================================================================
// Offline Screen Controller
// ============================================================================

export interface OfflineScreenCallbacks {
	onStart(): void;
	onOpenRegenerate(): void;
	onRefresh(): void;
	onClose(): void;
	requestRender(): void;
}

export class OfflineScreenController {
	private readonly snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>;
	private readonly callbacks: OfflineScreenCallbacks;
	private readonly listWindow = new ListWindow();
	private selectedKey: string;
	private manualScroll = false;
	private lastTotalRows = 0;
	private lastPageSize = 1;

	constructor(
		snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
		callbacks: OfflineScreenCallbacks,
		preferredKey?: string,
	) {
		this.snapshot = snapshot;
		this.callbacks = callbacks;
		this.selectedKey = preferredKey ?? (snapshot.invalidState ? "regenerate-state" : "start");
	}

	getSnapshot(): Extract<RemoteControlSnapshot, { kind: "offline" }> {
		return this.snapshot;
	}

	private selectableRows(): DisplayRow[] {
		return buildOfflineRows(this.snapshot, this.callbacks).filter((row) => row.key !== undefined);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.left")) {
			this.moveSelection(-1);
		} else if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.right")) {
			this.moveSelection(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scroll(-this.lastPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scroll(this.lastPageSize);
		} else if (kb.matches(data, "tui.select.confirm")) {
			const selectable = this.selectableRows();
			const match = selectable.find((row) => row.key === this.selectedKey) ?? selectable[0];
			match?.onPress?.();
			return;
		} else if (kb.matches(data, "app.remote.refresh")) {
			this.callbacks.onRefresh();
			return;
		} else {
			return;
		}
		this.callbacks.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.scroll(event.direction * 3);
		this.callbacks.requestRender();
		return true;
	}

	private moveSelection(delta: number): void {
		const selectable = this.selectableRows();
		if (selectable.length === 0) return;
		const index = selectable.findIndex((row) => row.key === this.selectedKey);
		if (index <= 0 && delta < 0 && this.listWindow.scrollTop > 0) {
			this.scroll(delta * 3);
			return;
		}
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.selectedKey = selectable[next]!.key!;
		this.manualScroll = false;
	}

	private scroll(delta: number): void {
		const maxStart = Math.max(0, this.lastTotalRows - this.lastPageSize);
		if (maxStart <= 0) return;
		this.listWindow.scrollTop = Math.max(0, Math.min(maxStart, this.listWindow.scrollTop + delta));
		this.manualScroll = true;
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const refreshItem = makeFooterButton(primaryKeyText("app.remote.refresh"), "Refresh", () =>
			this.callbacks.onRefresh(),
		);
		const closeItem = makeFooterButton(primaryKeyText("tui.select.cancel"), "Close", () => this.callbacks.onClose());
		const footerFrame = renderFooterFrame([refreshItem], closeItem, contentWidth, isTiny);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const rows = expandWrappedRows(buildOfflineRows(this.snapshot, this.callbacks), contentWidth);
		this.lastTotalRows = rows.length;
		this.lastPageSize = bodyHeight;

		const bodyFrame = renderRowListFrame({
			rows,
			width: contentWidth,
			height: bodyHeight,
			window: this.listWindow,
			selectedKey: this.selectedKey,
			activePane: true,
			manualScroll: this.manualScroll,
			onRowPress: (row) => {
				if (row.key) {
					this.selectedKey = row.key;
					this.manualScroll = false;
				}
				row.onPress?.();
				this.callbacks.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.selectedKey) {
					this.selectedKey = row.key;
					this.callbacks.requestRender();
				}
			},
		});

		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: "Remote Access",
			rightLabel: `Offline · ${this.snapshot.state}`,
			rightTone: "warning",
			bodyFrame,
			footerFrame,
		});
	}
}

// ============================================================================
// Confirm Dialog Controller (backed by ActionBar)
// ============================================================================

export class ConfirmDialogController {
	private readonly spec: ConfirmDialogSpec;
	private readonly actionBar: ActionBar;
	private readonly bodyWindow = new ListWindow();
	private readonly onCancel: () => void;
	private readonly requestRender: () => void;
	private lastTotalRows = 0;
	private lastPageSize = 1;

	constructor(spec: ConfirmDialogSpec, onCancel: () => void, requestRender: () => void) {
		this.spec = spec;
		this.onCancel = onCancel;
		this.requestRender = requestRender;
		this.actionBar = new ActionBar(TUI_SEMANTIC_THEME, {
			actions: spec.actions,
			selectedId: "cancel",
		});
		this.actionBar.focused = true;
		this.actionBar.onCancel = onCancel;
		this.actionBar.onAction = (id) => {
			if (id === "cancel") onCancel();
			else spec.onConfirm();
		};
	}

	invalidate(): void {
		this.actionBar.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollBody(-this.lastPageSize);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollBody(this.lastPageSize);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.focus.previous")) {
			this.actionBar.moveSelection(-1);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.focus.next")) {
			this.actionBar.moveSelection(1);
			this.requestRender();
			return;
		}
		this.actionBar.handleInput(data);
		this.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.scrollBody(event.direction * 3);
		this.requestRender();
		return true;
	}

	private scrollBody(delta: number): void {
		const maxStart = Math.max(0, this.lastTotalRows - this.lastPageSize);
		if (maxStart <= 0) return;
		this.bodyWindow.scrollTop = Math.max(0, Math.min(maxStart, this.bodyWindow.scrollTop + delta));
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const footerFrame = buildInlineRow(
			[makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel", () => this.onCancel())],
			contentWidth,
		);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const actionFrame = this.actionBar.render(contentWidth);

		// On ultra-short viewports where wrapped ActionBar fills or exceeds bodyHeight,
		// slice around the currently selected button row so the focused button is always visible.
		if (bodyHeight <= actionFrame.lines.length) {
			this.lastTotalRows = 0;
			this.lastPageSize = 1;
			const enabledActions = this.spec.actions.filter((action) => !action.disabled);
			const selectedActionIndex = Math.max(
				0,
				enabledActions.findIndex((action) => action.id === this.actionBar.getSelectedId()),
			);
			const actionButtons = getInlineButtons(actionFrame);
			const selectedButtonRow = actionButtons[selectedActionIndex]?.y ?? 0;
			const maxStart = Math.max(0, actionFrame.lines.length - bodyHeight);
			const startRow = Math.max(0, Math.min(maxStart, selectedButtonRow - bodyHeight + 1));
			return wrapBorderedFrame({
				width,
				height,
				tiny: isTiny,
				title: this.spec.title,
				rightLabel: "Confirm",
				rightTone: this.spec.tone,
				bodyFrame: sliceRenderFrame(actionFrame, startRow, startRow + bodyHeight),
				footerFrame,
			});
		}

		const hasGapRow = bodyHeight > actionFrame.lines.length + 1;
		const textHeight = Math.max(1, bodyHeight - actionFrame.lines.length - (hasGapRow ? 1 : 0));
		const wrappedBody = expandWrappedRows(this.spec.bodyRows, contentWidth);
		this.lastTotalRows = wrappedBody.length;
		this.lastPageSize = textHeight;

		const textFrame = renderRowListFrame({
			rows: wrappedBody,
			width: contentWidth,
			height: textHeight,
			window: this.bodyWindow,
			selectedKey: "",
			activePane: false,
			manualScroll: true,
			onRowPress: () => {},
		});

		const bodyFrame = hasGapRow
			? concatRenderFrames([textFrame, createRenderFrame([""]), actionFrame])
			: concatRenderFrames([textFrame, actionFrame]);

		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: this.spec.title,
			rightLabel: "Confirm",
			rightTone: this.spec.tone,
			bodyFrame,
			footerFrame,
		});
	}
}

// ============================================================================
// Picker Modal Controller (backed by SelectList with dynamic setMaxVisible)
// ============================================================================

export interface PickerModalOptions {
	readonly selectList: SelectList;
	readonly itemCount: number;
	readonly title: string;
	readonly rightLabel: string;
	readonly cancelLabel: string;
	readonly introRows: readonly DisplayRow[];
	readonly captionRows: readonly DisplayRow[];
	/** Hide `captionRows` when `contentWidth` already fits the full single-line `SelectList` descriptions. */
	readonly showCaptionBelowWidth?: number;
	readonly onCancel: () => void;
	readonly requestRender: () => void;
}

export class PickerModalController {
	private readonly options: PickerModalOptions;

	constructor(options: PickerModalOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.options.selectList.invalidate();
	}

	handleInput(data: string): void {
		this.options.selectList.handleInput(data);
		this.options.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.options.selectList.handleWheel(event);
		return true;
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const footerFrame = buildInlineRow(
			[
				makeFooterButton(primaryKeyText("tui.select.cancel"), this.options.cancelLabel, () =>
					this.options.onCancel(),
				),
			],
			contentWidth,
		);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		const fullIntro = expandWrappedRows(this.options.introRows, contentWidth);
		const activeCaptions =
			this.options.showCaptionBelowWidth !== undefined && contentWidth >= this.options.showCaptionBelowWidth
				? []
				: this.options.captionRows;
		const fullCaption = expandWrappedRows(activeCaptions, contentWidth);
		const minListBudget = this.options.itemCount > 1 && bodyHeight >= 2 ? 2 : 1;

		// Fit SelectList + intro + caption dynamically on every render so resizes and small
		// viewports never clip the selected row or scroll indicator off-screen.
		let intro = fullIntro;
		let includeBlankAfterIntro = bodyHeight >= fullIntro.length + 1 + minListBudget + fullCaption.length;
		let caption = fullCaption;

		let listBudget = bodyHeight - intro.length - (includeBlankAfterIntro ? 1 : 0) - caption.length;
		if (listBudget < minListBudget && caption.length > 0) {
			const trimmedCaption = caption[0]?.text === "" ? caption.slice(1) : caption;
			const maxCap = Math.max(0, bodyHeight - intro.length - minListBudget);
			caption = trimmedCaption.slice(0, maxCap);
			includeBlankAfterIntro = false;
			listBudget = bodyHeight - intro.length - caption.length;
		}
		if (listBudget < minListBudget && intro.length > 0) {
			const maxIntro = Math.max(0, bodyHeight - minListBudget);
			intro = intro.slice(0, maxIntro);
			caption = [];
			includeBlankAfterIntro = false;
			listBudget = Math.max(1, bodyHeight - intro.length);
		}

		// When SelectList overflows (`itemCount > maxVisible`), it appends 1 `(i/n)` scroll info line.
		const maxVisible = listBudget >= this.options.itemCount ? this.options.itemCount : Math.max(1, listBudget - 1);
		this.options.selectList.setMaxVisible(maxVisible);
		const listFrame = this.options.selectList.render(contentWidth);

		const parts: RenderFrame[] = [];
		if (intro.length > 0) parts.push(renderStaticRowsFrame(intro, contentWidth));
		if (includeBlankAfterIntro) parts.push(createRenderFrame([""]));
		parts.push(listFrame);
		if (caption.length > 0) parts.push(renderStaticRowsFrame(caption, contentWidth));

		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: this.options.title,
			rightLabel: this.options.rightLabel,
			rightTone: "muted",
			bodyFrame: concatRenderFrames(parts),
			footerFrame,
		});
	}
}

// ============================================================================
// Master-Detail Screen Controller
// ============================================================================

export interface MasterDetailEnv {
	getCurrentWorkspaceName(): string | undefined;
	getCurrentWorkspacePath(): string;
	getCurrentSessionId(): string | undefined;
	requestRender(): void;
	onStateChange(): void;
	onRefresh(): void;
	onOpenPairing(): void;
	onToggleKeepAwake(): void;
	onCheckRelay(): void;
	onRegisterCurrent(): void;
	onOpenCredentialReset(): void;
	onApplyPreset(clientNodeId: string, preset: Parameters<DetailActionCallbacks["onApplyPreset"]>[1]): void;
	onOpenFullAccessConfirm(clientNodeId: string): void;
	onOpenRevoke(clientNodeId: string): void;
	onOpenRepair(clientNodeId: string): void;
	onOpenUnregister(workspaceName: string): void;
	onClose(): void;
}

export class MasterDetailScreenController {
	private readonly env: MasterDetailEnv;
	private readonly railWindow = new ListWindow();
	private readonly detailWindow = new ListWindow();

	private selectedEntity: SelectedEntity = { kind: "status" };
	private focusedPane: "rail" | "detail" = "rail";
	private detailSelectedKey = "";
	private manualDetailScroll = false;

	private lastLayoutMode: "wide" | "narrow" | "tiny" = "wide";
	private lastDividerX = 0;
	private lastRailTopRow = 1;
	private lastRailRows: DisplayRow[] = [];
	private lastRailPageSize = 1;
	private lastDetailWidth = 80;
	private lastDetailTotalRows = 0;
	private lastDetailPageSize = 1;

	constructor(env: MasterDetailEnv) {
		this.env = env;
	}

	isViewingDevice(clientNodeId: string): boolean {
		return this.selectedEntity.kind === "device" && this.selectedEntity.clientNodeId === clientNodeId;
	}

	setSelectedEntityToStatus(status: RemoteStatus): void {
		this.selectedEntity = { kind: "status" };
		this.detailSelectedKey = this.defaultDetailKeyFor(status, { kind: "status" });
		this.detailWindow.reset();
		this.manualDetailScroll = false;
		this.env.onStateChange();
	}

	needsRelativeClock(): boolean {
		return (
			this.selectedEntity.kind === "status" ||
			this.selectedEntity.kind === "device" ||
			this.selectedEntity.kind === "revoked"
		);
	}

	resetWindows(preserveNoticeAtTop: boolean): void {
		this.railWindow.reset();
		this.detailWindow.reset();
		this.manualDetailScroll = this.selectedEntity.kind === "diagnostics" || preserveNoticeAtTop;
	}

	revealTopNotice(): void {
		this.detailWindow.reset();
		this.manualDetailScroll = true;
	}

	reconcile(status: RemoteStatus, preferredDetailKey?: string): void {
		if (this.selectedEntity.kind === "device") {
			const deviceId = this.selectedEntity.clientNodeId;
			if (!status.clients.some((c) => c.clientNodeId === deviceId)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		} else if (this.selectedEntity.kind === "revoked") {
			const revokedId = this.selectedEntity.clientNodeId;
			if (!status.revokedClients.some((c) => c.clientNodeId === revokedId)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		} else if (this.selectedEntity.kind === "workspace") {
			const workspaceName = this.selectedEntity.name;
			if (!status.workspaces.some((w) => w.name === workspaceName)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		}

		const candidate =
			preferredDetailKey ?? (this.detailSelectedKey || this.defaultDetailKeyFor(status, this.selectedEntity));
		const selectableKeys = new Set(
			this.currentSelectableDetailRows(status)
				.map((row) => row.key)
				.filter((key): key is string => key !== undefined),
		);
		if (selectableKeys.size === 0) {
			this.detailSelectedKey = "";
		} else if (selectableKeys.has(candidate)) {
			this.detailSelectedKey = candidate;
		} else {
			const fallback = this.defaultDetailKeyFor(status, this.selectedEntity);
			this.detailSelectedKey = selectableKeys.has(fallback) ? fallback : ([...selectableKeys][0] ?? "");
		}
	}

	setDetailSelectedKey(key: string): void {
		this.detailSelectedKey = key;
	}

	/** Return `true` if Escape backed out of narrow detail into the rail, `false` if `/remote` should close. */
	handleBackOrClose(): boolean {
		if (this.lastLayoutMode !== "wide" && this.focusedPane === "detail") {
			this.focusedPane = "rail";
			this.env.requestRender();
			return true;
		}
		return false;
	}

	triggerContextDestructiveAction(status: RemoteStatus): void {
		const entity = this.selectedEntity;
		if (entity.kind === "device") {
			this.env.onOpenRevoke(entity.clientNodeId);
		} else if (entity.kind === "revoked") {
			const client = status.revokedClients.find((candidate) => candidate.clientNodeId === entity.clientNodeId);
			if (client && client.rePairApprovedAtMs === undefined) {
				this.env.onOpenRepair(entity.clientNodeId);
			}
		} else if (entity.kind === "workspace") {
			this.env.onOpenUnregister(entity.name);
		}
	}

	handleWheel(event: MouseWheelEvent, status: RemoteStatus): boolean {
		const { direction } = event;
		if (this.lastLayoutMode === "wide") {
			if (event.x <= this.lastDividerX) {
				this.wheelRail(status, direction, event.y - this.lastRailTopRow);
			} else {
				this.scrollDetail(direction * 3);
			}
		} else if (this.focusedPane === "rail") {
			this.wheelRail(status, direction, event.y - this.lastRailTopRow);
		} else {
			this.scrollDetail(direction * 3);
		}
		this.env.requestRender();
		return true;
	}

	handleInput(data: string, status: RemoteStatus): void {
		const kb = getKeybindings();
		const capabilities = deriveRemoteCapabilities(
			status,
			this.env.getCurrentWorkspaceName(),
			this.env.getCurrentWorkspacePath(),
		);

		if (kb.matches(data, "app.remote.refresh")) {
			this.env.onRefresh();
			return;
		}
		if (kb.matches(data, "app.remote.pair")) {
			if (capabilities.canPair) this.env.onOpenPairing();
			return;
		}
		if (kb.matches(data, "app.remote.keepAwake")) {
			this.env.onToggleKeepAwake();
			return;
		}
		if (kb.matches(data, "app.remote.checkRelay")) {
			if (capabilities.needsRelayRecovery) this.env.onCheckRelay();
			return;
		}
		if (kb.matches(data, "app.remote.revoke")) {
			this.triggerContextDestructiveAction(status);
			return;
		}

		if (kb.matches(data, "tui.focus.next") || kb.matches(data, "tui.focus.previous")) {
			if (this.focusedPane === "rail") this.enterDetailPane(status);
			else this.focusedPane = "rail";
			this.env.requestRender();
			return;
		}

		if (this.focusedPane === "rail") {
			if (kb.matches(data, "tui.select.up")) {
				this.moveRailSelection(status, -1);
			} else if (kb.matches(data, "tui.select.down")) {
				this.moveRailSelection(status, 1);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.moveRailSelection(status, -Math.max(1, this.lastRailPageSize - 2));
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.moveRailSelection(status, Math.max(1, this.lastRailPageSize - 2));
			} else if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.confirm")) {
				this.enterDetailPane(status);
			} else {
				return;
			}
			this.env.requestRender();
			return;
		}

		// Detail pane focused
		if (kb.matches(data, "tui.select.left")) {
			this.focusedPane = "rail";
			this.env.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			this.moveDetailSelection(status, -1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.moveDetailSelection(status, 1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollDetail(-this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollDetail(this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.toggle")) {
			this.activateDetailSelection(status);
			return;
		} else {
			return;
		}
		this.env.requestRender();
	}

	private selectEntity(status: RemoteStatus, entity: SelectedEntity, focusDetail = false): void {
		const changed = entityKey(this.selectedEntity) !== entityKey(entity);
		this.selectedEntity = entity;
		if (changed) {
			this.detailWindow.reset();
			this.manualDetailScroll = entity.kind === "diagnostics";
			this.detailSelectedKey = this.defaultDetailKeyFor(status, entity);
			this.env.onStateChange();
		}
		if (focusDetail) this.focusedPane = "detail";
	}

	private enterDetailPane(status: RemoteStatus): void {
		this.focusedPane = "detail";
		if (!this.detailSelectedKey) {
			this.detailSelectedKey = this.defaultDetailKeyFor(status, this.selectedEntity);
		}
	}

	defaultDetailKeyFor(status: RemoteStatus, entity: SelectedEntity): string {
		const capabilities = deriveRemoteCapabilities(
			status,
			this.env.getCurrentWorkspaceName(),
			this.env.getCurrentWorkspacePath(),
		);
		if (entity.kind === "status") {
			if (capabilities.needsRelayRecovery) return "check-relay-access";
			if (capabilities.canPair) return "pair";
			if (capabilities.sharedWorkspaces.length === 0) return "register-current";
			return "toggle-keep-awake";
		}
		if (entity.kind === "device") {
			const client = status.clients.find((c) => c.clientNodeId === entity.clientNodeId);
			const preset = client ? detectClientAccessPreset(client) : "coding";
			return `preset:${preset === "custom" ? "coding" : preset}`;
		}
		if (entity.kind === "revoked") {
			const client = status.revokedClients.find((c) => c.clientNodeId === entity.clientNodeId);
			return client?.rePairApprovedAtMs !== undefined && capabilities.canPair
				? "pair"
				: `approve-repair-open:${entity.clientNodeId}`;
		}
		if (entity.kind === "workspace") {
			return `unregister-open:${entity.name}`;
		}
		return "refresh";
	}

	private allRailEntities(status: RemoteStatus): SelectedEntity[] {
		const entities: SelectedEntity[] = [{ kind: "status" }];
		for (const client of status.clients) entities.push({ kind: "device", clientNodeId: client.clientNodeId });
		for (const client of status.revokedClients) entities.push({ kind: "revoked", clientNodeId: client.clientNodeId });
		for (const workspace of status.workspaces) entities.push({ kind: "workspace", name: workspace.name });
		entities.push({ kind: "diagnostics" });
		return entities;
	}

	private moveRailSelection(status: RemoteStatus, delta: number): void {
		const entities = this.allRailEntities(status);
		const currentKey = entityKey(this.selectedEntity);
		const index = entities.findIndex((entity) => entityKey(entity) === currentKey);
		const next = Math.max(0, Math.min(entities.length - 1, (index < 0 ? 0 : index) + delta));
		this.selectEntity(status, entities[next]!);
	}

	private wheelRail(status: RemoteStatus, direction: -1 | 1, hoveredLocalRow: number): void {
		const entities = this.allRailEntities(status);
		const keyToIndex = new Map(entities.map((entity, index) => [entityKey(entity), index] as const));
		const currentIndex = keyToIndex.get(entityKey(this.selectedEntity)) ?? 0;
		const result = this.railWindow.wheelRows(
			this.lastRailRows,
			this.lastRailPageSize,
			currentIndex,
			direction,
			hoveredLocalRow,
			(row) => (row.key !== undefined ? keyToIndex.get(row.key) : undefined),
		);
		if (result.handled) {
			if (result.changed && entities[result.selectedIndex]) {
				this.selectEntity(status, entities[result.selectedIndex]!);
			}
			return;
		}
		this.moveRailSelection(status, direction);
	}

	private detailActionCallbacks(): DetailActionCallbacks {
		return {
			onCheckRelay: () => this.env.onCheckRelay(),
			onOpenPairing: () => this.env.onOpenPairing(),
			onToggleKeepAwake: () => this.env.onToggleKeepAwake(),
			onRegisterCurrent: () => this.env.onRegisterCurrent(),
			onOpenCredentialReset: () => this.env.onOpenCredentialReset(),
			onRefresh: () => this.env.onRefresh(),
			onApplyPreset: (clientNodeId, preset) => this.env.onApplyPreset(clientNodeId, preset),
			onOpenFullAccessConfirm: (clientNodeId) => this.env.onOpenFullAccessConfirm(clientNodeId),
			onOpenRevoke: (clientNodeId) => this.env.onOpenRevoke(clientNodeId),
			onOpenRepair: (clientNodeId) => this.env.onOpenRepair(clientNodeId),
			onOpenUnregister: (workspaceName) => this.env.onOpenUnregister(workspaceName),
		};
	}

	/** Derive actionable detail rows directly from current `status` and `selectedEntity` (zero stale caches). */
	private currentSelectableDetailRows(status: RemoteStatus): DisplayRow[] {
		return this.buildSelectedDetailRows(status, Math.max(48, this.lastDetailWidth)).filter(
			(row) => row.key !== undefined,
		);
	}

	private moveDetailSelection(status: RemoteStatus, delta: number): void {
		const selectable = this.currentSelectableDetailRows(status);
		if (selectable.length === 0) {
			this.scrollDetail(delta * 3);
			return;
		}
		const index = selectable.findIndex((row) => row.key === this.detailSelectedKey);
		// At top item pressing Up, scroll up to reveal header/notice rows instead of snapping back down.
		if (index <= 0 && delta < 0) {
			if (this.detailWindow.scrollTop > 0) this.scrollDetail(delta * 3);
			return;
		}
		if (selectable.length === 1 && delta > 0) {
			this.scrollDetail(delta * 3);
			return;
		}
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.detailSelectedKey = selectable[next]!.key!;
		this.manualDetailScroll = false;
	}

	private scrollDetail(delta: number): void {
		const maxStart = Math.max(0, this.lastDetailTotalRows - this.lastDetailPageSize);
		if (maxStart <= 0) return;
		this.detailWindow.scrollTop = Math.max(0, Math.min(maxStart, this.detailWindow.scrollTop + delta));
		this.manualDetailScroll = true;
	}

	private activateDetailSelection(status: RemoteStatus): void {
		const selectable = this.currentSelectableDetailRows(status);
		const match = selectable.find((row) => row.key === this.detailSelectedKey) ?? selectable[0];
		match?.onPress?.();
		this.env.requestRender();
	}

	render(
		width: number,
		height: number,
		tiny: boolean,
		status: RemoteStatus,
		inlineNotice: { pending?: string; notice?: string; noticeTone?: NoticeTone },
	): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		this.lastLayoutMode = isTiny ? "tiny" : width >= WIDE_SPLIT_MIN_WIDTH ? "wide" : "narrow";
		if (this.lastLayoutMode === "wide") {
			return this.renderWide(width, height, status, inlineNotice);
		}
		return this.renderNarrow(width, height, isTiny, status, inlineNotice);
	}

	private renderWide(
		width: number,
		height: number,
		status: RemoteStatus,
		inlineNotice: { pending?: string; notice?: string; noticeTone?: NoticeTone },
	): RenderFrame {
		const contentWidth = Math.max(1, width - 4);
		const footerFrame = this.renderFooter(status, contentWidth, false);
		const bodyHeight = Math.max(1, height - 3 - footerFrame.lines.length);
		const railWidth = RAIL_WIDTH;
		const dividerWidth = 3;
		const detailWidth = Math.max(1, contentWidth - railWidth - dividerWidth);
		this.lastDividerX = 2 + railWidth + 1;
		this.lastRailTopRow = 1;

		const railRows = buildRailRows(
			status,
			railWidth,
			this.env.getCurrentWorkspaceName(),
			this.env.getCurrentWorkspacePath(),
			(entity) => {
				this.selectEntity(status, entity, false);
				this.focusedPane = "rail";
			},
		);
		this.lastRailRows = railRows;
		this.lastRailPageSize = bodyHeight;

		// Wide split uses click-to-select + declarative hoverStyle so passive pointer movement
		// never steals focus from the detail pane or resets detail scroll.
		const railFrame = renderRowListFrame({
			rows: railRows,
			width: railWidth,
			height: bodyHeight,
			window: this.railWindow,
			selectedKey: entityKey(this.selectedEntity),
			activePane: this.focusedPane === "rail",
			manualScroll: false,
			onRowPress: (row) => {
				row.onPress?.();
				this.env.requestRender();
			},
		});

		const detailFrame = this.renderDetailPaneFrame(status, detailWidth, bodyHeight, inlineNotice);
		const dividerLines = Array.from({ length: bodyHeight }, () => ` ${theme.fg("borderMuted", "│")} `);
		const splitStack = new HStack([
			{ component: { invalidate() {}, render: () => railFrame }, basis: railWidth, shrink: 0 },
			{
				component: { invalidate() {}, render: () => createRenderFrame(dividerLines) },
				basis: dividerWidth,
				shrink: 0,
			},
			{ component: { invalidate() {}, render: () => detailFrame }, basis: detailWidth, grow: 1 },
		]);

		const summary = statusSummaryBadge(status, false);
		return wrapBorderedFrame({
			width,
			height,
			tiny: false,
			title: "Remote Access",
			rightLabel: summary.text,
			rightTone: summary.tone,
			dividerColumn: this.lastDividerX,
			bodyFrame: splitStack.render(contentWidth),
			footerFrame,
		});
	}

	private renderNarrow(
		width: number,
		height: number,
		tiny: boolean,
		status: RemoteStatus,
		inlineNotice: { pending?: string; notice?: string; noticeTone?: NoticeTone },
	): RenderFrame {
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const footerFrame = this.renderFooter(status, contentWidth, tiny);
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		if (this.focusedPane === "rail") {
			const rawBanner = expandWrappedRows(this.buildNarrowTopBanner(status, inlineNotice), contentWidth);
			// Cap banner height so at least 3 rail rows remain visible even on very short terminals.
			const maxBannerRows = Math.max(0, bodyHeight - 3);
			const bannerRows = rawBanner.slice(0, maxBannerRows);
			const listHeight = Math.max(1, bodyHeight - bannerRows.length);
			this.lastRailTopRow = 1 + bannerRows.length;

			const railRows = buildRailRows(
				status,
				contentWidth,
				this.env.getCurrentWorkspaceName(),
				this.env.getCurrentWorkspacePath(),
				(entity) => this.selectEntity(status, entity, true),
			);
			this.lastRailRows = railRows;
			this.lastRailPageSize = listHeight;

			const railFrame = renderRowListFrame({
				rows: railRows,
				width: contentWidth,
				height: listHeight,
				window: this.railWindow,
				selectedKey: entityKey(this.selectedEntity),
				activePane: true,
				manualScroll: false,
				maxBadgeSpan: 48,
				onRowPress: (row) => {
					row.onPress?.();
					this.env.requestRender();
				},
			});

			const bodyFrame =
				bannerRows.length > 0
					? concatRenderFrames([renderStaticRowsFrame(bannerRows, contentWidth), railFrame])
					: railFrame;
			const summary = statusSummaryBadge(status, true);
			return wrapBorderedFrame({
				width,
				height,
				tiny,
				title: "Remote Access",
				rightLabel: summary.text,
				rightTone: summary.tone,
				bodyFrame,
				footerFrame,
			});
		}

		const detailFrame = this.renderDetailPaneFrame(status, contentWidth, bodyHeight, inlineNotice);
		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title: `Remote Access › ${detailPaneTitle(status, this.selectedEntity)}`,
			rightLabel: "← Back",
			rightTone: "muted",
			bodyFrame: detailFrame,
			footerFrame,
		});
	}

	private renderDetailPaneFrame(
		status: RemoteStatus,
		width: number,
		height: number,
		inlineNotice: { pending?: string; notice?: string; noticeTone?: NoticeTone },
	): RenderFrame {
		this.lastDetailWidth = width;
		// Reconcile `detailSelectedKey` before building rows so device `PREVIEW (...)` renders on the first frame.
		let detailRows = this.buildSelectedDetailRows(status, width);
		const selectableKeys = new Set(
			detailRows.map((row) => row.key).filter((key): key is string => key !== undefined),
		);
		if (selectableKeys.size > 0 && !selectableKeys.has(this.detailSelectedKey)) {
			const fallback = this.defaultDetailKeyFor(status, this.selectedEntity);
			this.detailSelectedKey = selectableKeys.has(fallback) ? fallback : ([...selectableKeys][0] ?? "");
			if (this.selectedEntity.kind === "device") {
				detailRows = this.buildSelectedDetailRows(status, width);
			}
		}

		const rawRows: DisplayRow[] = [];
		if (inlineNotice.pending) {
			rawRows.push({ text: `${currentSpinnerFrame()} ${inlineNotice.pending}`, tone: "accent", wrap: true });
			rawRows.push({ text: "" });
		} else if (inlineNotice.notice) {
			rawRows.push({ text: inlineNotice.notice, tone: inlineNotice.noticeTone ?? "success", wrap: true });
			rawRows.push({ text: "" });
		}
		for (const row of detailRows) rawRows.push(row);

		const wrapped = expandWrappedRows(rawRows, width);
		this.lastDetailTotalRows = wrapped.length;
		this.lastDetailPageSize = height;

		return renderRowListFrame({
			rows: wrapped,
			width,
			height,
			window: this.detailWindow,
			selectedKey: this.detailSelectedKey,
			activePane: this.focusedPane === "detail",
			manualScroll: this.manualDetailScroll,
			maxBadgeSpan: 56,
			onRowPress: (row) => {
				this.focusedPane = "detail";
				if (row.key) {
					this.detailSelectedKey = row.key;
					this.manualDetailScroll = false;
				}
				row.onPress?.();
				this.env.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.detailSelectedKey) {
					this.detailSelectedKey = row.key;
					this.env.requestRender();
				}
			},
		});
	}

	private buildSelectedDetailRows(status: RemoteStatus, width: number): DisplayRow[] {
		const callbacks = this.detailActionCallbacks();
		const wsName = this.env.getCurrentWorkspaceName();
		const wsPath = this.env.getCurrentWorkspacePath();
		const sessionId = this.env.getCurrentSessionId();

		if (this.selectedEntity.kind === "status") {
			return buildStatusDetailRows(status, width, sessionId, wsName, wsPath, callbacks);
		}
		if (this.selectedEntity.kind === "device") {
			const clientNodeId = this.selectedEntity.clientNodeId;
			const client = status.clients.find((c) => c.clientNodeId === clientNodeId);
			if (!client) return buildStatusDetailRows(status, width, sessionId, wsName, wsPath, callbacks);
			return buildDeviceDetailRows(status, client, width, this.detailSelectedKey, callbacks);
		}
		if (this.selectedEntity.kind === "revoked") {
			const clientNodeId = this.selectedEntity.clientNodeId;
			const client = status.revokedClients.find((c) => c.clientNodeId === clientNodeId);
			if (!client) return buildStatusDetailRows(status, width, sessionId, wsName, wsPath, callbacks);
			return buildRevokedDetailRows(status, client, wsName, wsPath, callbacks);
		}
		if (this.selectedEntity.kind === "workspace") {
			const workspaceName = this.selectedEntity.name;
			const workspace = status.workspaces.find((w) => w.name === workspaceName);
			if (!workspace) return buildStatusDetailRows(status, width, sessionId, wsName, wsPath, callbacks);
			return buildWorkspaceDetailRows(status, workspace, wsName, wsPath, callbacks);
		}
		return buildDiagnosticsDetailRows(status, width, sessionId, wsName, wsPath, callbacks);
	}

	private buildNarrowTopBanner(
		status: RemoteStatus,
		inlineNotice: { pending?: string; notice?: string; noticeTone?: NoticeTone },
	): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const capabilities = deriveRemoteCapabilities(
			status,
			this.env.getCurrentWorkspaceName(),
			this.env.getCurrentWorkspacePath(),
		);
		if (inlineNotice.pending) {
			rows.push({ text: `${currentSpinnerFrame()} ${inlineNotice.pending}`, tone: "accent", wrap: true });
		} else if (inlineNotice.notice) {
			rows.push({ text: inlineNotice.notice, tone: inlineNotice.noticeTone ?? "success", wrap: true });
		}
		if (capabilities.needsRelayRecovery && status.relayCredential) {
			const checkKey = primaryKeyText("app.remote.checkRelay");
			const suffix = checkKey ? ` · press ${checkKey} to check` : "";
			rows.push({
				text: `! ${RELAY_CREDENTIAL_DETAILS[status.relayCredential.state].label}${suffix}`,
				tone: "warning",
				wrap: true,
			});
		}
		if (rows.length > 0) rows.push({ text: "" });
		return rows;
	}

	private renderFooter(status: RemoteStatus, width: number, tiny: boolean): RenderFrame {
		const capabilities = deriveRemoteCapabilities(
			status,
			this.env.getCurrentWorkspaceName(),
			this.env.getCurrentWorkspacePath(),
		);
		const actionItems: InlineRowItem[] = [];
		if (capabilities.canPair) {
			actionItems.push(makeFooterButton(primaryKeyText("app.remote.pair"), "Pair", () => this.env.onOpenPairing()));
		}
		if (capabilities.needsRelayRecovery) {
			actionItems.push(
				makeFooterButton(primaryKeyText("app.remote.checkRelay"), "Check relay", () => this.env.onCheckRelay()),
			);
		}
		const keepAwake = formatKeepAwakeSummary(status.keepAwake);
		actionItems.push(
			makeFooterButton(primaryKeyText("app.remote.keepAwake"), `Awake: ${keepAwake.short}`, () =>
				this.env.onToggleKeepAwake(),
			),
		);
		if (this.selectedEntity.kind === "device") {
			actionItems.push(
				makeFooterButton(primaryKeyText("app.remote.revoke"), "Revoke", () =>
					this.triggerContextDestructiveAction(status),
				),
			);
		} else if (this.selectedEntity.kind === "revoked") {
			const revokedId = this.selectedEntity.clientNodeId;
			const client = status.revokedClients.find((c) => c.clientNodeId === revokedId);
			if (client && client.rePairApprovedAtMs === undefined) {
				actionItems.push(
					makeFooterButton(primaryKeyText("app.remote.revoke"), "Re-pair", () =>
						this.triggerContextDestructiveAction(status),
					),
				);
			}
		} else if (this.selectedEntity.kind === "workspace") {
			actionItems.push(
				makeFooterButton(primaryKeyText("app.remote.revoke"), "Unregister", () =>
					this.triggerContextDestructiveAction(status),
				),
			);
		}
		actionItems.push(makeFooterButton(primaryKeyText("app.remote.refresh"), "Refresh", () => this.env.onRefresh()));

		const closeItem = makeFooterButton(
			primaryKeyText("tui.select.cancel"),
			this.lastLayoutMode !== "wide" && this.focusedPane === "detail" ? "Back" : "Close",
			() => {
				if (!this.handleBackOrClose()) this.env.onClose();
			},
		);

		return renderFooterFrame(actionItems, closeItem, width, tiny);
	}
}
