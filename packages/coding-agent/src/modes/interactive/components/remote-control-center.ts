import {
	ActionBar,
	buildInlineRow,
	type Component,
	concatRenderFrames,
	createRenderFrame,
	getKeybindings,
	HStack,
	type InlineRowItem,
	ListWindow,
	type MouseWheelEvent,
	onAnimationTick,
	type RenderFrame,
	type SelectItem,
	SelectList,
	sliceRenderFrame,
	wrapInlineRows,
} from "@hansjm10/volt-tui";
import {
	IROH_REMOTE_ACCESS_PRESET_NAMES,
	type IrohRemoteAccessPresetName,
	isIrohRemoteAccessPresetName,
} from "../../../core/remote/iroh/access-grant.ts";
import { getSelectListTheme, theme } from "../../../core/theme/runtime.ts";
import type { ControlEvent } from "../../../daemon/control-protocol.ts";
import { TUI_SEMANTIC_THEME } from "../ui-node/semantic-theme.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import {
	createRemoteControlBackend,
	type PairingProgress,
	type RemoteControlBackend,
	RemoteControlRequestError,
	type RemoteControlSnapshot,
	type RemotePairingHandle,
	type RemoteStatus,
} from "./remote-control-backend.ts";
import {
	isPairingTicketActive,
	type PairingModalState,
	type PairingViewCallbacks,
	RemotePairingView,
} from "./remote-control-pairing.ts";
import {
	ACCESS_PRESET_DETAILS,
	abbreviatedId,
	buildConfirmCredentialResetSpec,
	buildConfirmFullAccessSpec,
	buildConfirmRecoverSpec,
	buildConfirmRegenerateSpec,
	buildConfirmRepairSpec,
	buildConfirmRevokeSpec,
	buildConfirmUnregisterSpec,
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
	detailPaneTitle,
	detectClientAccessPreset,
	entityKey,
	expandWrappedRows,
	formatKeepAwakeSummary,
	makeFooterButton,
	type NoticeTone,
	padFrameToHeight,
	RELAY_CREDENTIAL_DETAILS,
	relayAccessNeedsRecovery,
	renderRowListFrame,
	resolveCurrentWorkspace,
	type SelectedEntity,
	sanitizeTerminalText,
	statusSummaryBadge,
	supportsSafePairing,
	wrapBorderedFrame,
} from "./remote-control-views.ts";

export {
	createRemoteControlBackend,
	type RemoteControlBackend,
	RemoteControlRequestError,
	type RemoteControlSnapshot,
	type RemotePairingHandle,
};

const WIDE_SPLIT_MIN_WIDTH = 100;
const RAIL_WIDTH = 34;
const RELATIVE_TICK_MS = 1000;

export interface RemoteControlCenterOptions {
	getTerminalRows(): number;
	getCurrentWorkspaceName(): string | undefined;
	getCurrentWorkspacePath(): string;
	getCurrentSessionId(): string | undefined;
	requestRender(): void;
	copyText(text: string): Promise<void>;
	onClose(): void;
}

type OnlineModal =
	| { kind: "access-picker"; notice?: string }
	| { kind: "workspace-picker"; access: IrohRemoteAccessPresetName }
	| { kind: "confirm-credential-reset"; error?: string }
	| {
			kind: "confirm-recover";
			workspaceName: string;
			access: IrohRemoteAccessPresetName;
			backupPath: string;
	  }
	| { kind: "confirm-revoke"; clientNodeId: string }
	| { kind: "confirm-repair"; clientNodeId: string }
	| { kind: "confirm-full-access"; clientNodeId: string }
	| { kind: "confirm-unregister"; workspaceName: string }
	| PairingModalState;

type View =
	| { kind: "loading"; label: string }
	| { kind: "offline"; snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }> }
	| { kind: "confirm-regenerate"; snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }> }
	| {
			kind: "online";
			status: RemoteStatus;
			notice?: string;
			noticeTone?: NoticeTone;
			modal?: OnlineModal;
	  };

export class RemoteControlCenterComponent implements Component {
	private readonly backend: RemoteControlBackend;
	private readonly options: RemoteControlCenterOptions;
	private readonly railWindow = new ListWindow();
	private readonly detailWindow = new ListWindow();
	private readonly offlineWindow = new ListWindow();
	private readonly confirmWindow = new ListWindow();
	private readonly pairingView = new RemotePairingView();

	private view: View = { kind: "loading", label: "Checking voltd…" };
	private selectedEntity: SelectedEntity = { kind: "status" };
	private focusedPane: "rail" | "detail" = "rail";
	private detailSelectedKey = "";
	private offlineSelectedKey = "start";
	private manualDetailScroll = false;

	private lastLayoutMode: "wide" | "narrow" | "tiny" = "wide";
	private lastDividerX = 0;
	private lastRailRows: DisplayRow[] = [];
	private lastRailPageSize = 1;
	private lastDetailRows: DisplayRow[] = [];
	private lastDetailPageSize = 1;
	private lastOfflineRows: DisplayRow[] = [];
	private lastOfflinePageSize = 1;
	private lastConfirmBodyRows: DisplayRow[] = [];
	private lastConfirmPageSize = 1;

	private activeSelectList: SelectList | undefined;
	private activeConfirmBar: ActionBar | undefined;
	private activeConfirmSpec: ConfirmDialogSpec | undefined;

	private pendingNotice: string | undefined;
	private accessUpdateGeneration: number | undefined;
	private pairingHandle: RemotePairingHandle | undefined;
	private unsubscribeEvents: (() => void) | undefined;
	private unsubscribeAnimation: (() => void) | undefined;
	private relativeTimer: ReturnType<typeof setInterval> | undefined;
	private generation = 0;
	private pairingAttempt = 0;
	private disposed = false;

	constructor(backend: RemoteControlBackend, options: RemoteControlCenterOptions) {
		this.backend = backend;
		this.options = options;
	}

	async start(): Promise<void> {
		this.unsubscribeEvents ??= this.backend.subscribeEvents((event) => this.onDaemonEvent(event));
		await this.refresh();
	}

	invalidate(): void {}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.generation++;
		this.disposePairing();
		this.stopAnimation();
		this.stopRelativeTimer();
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = undefined;
		this.pairingView.dispose();
		void this.backend.close();
	}

	// ============================================================================
	// Lifecycle, Timers & Daemon Events
	// ============================================================================

	private nextGeneration(): number {
		this.generation += 1;
		this.pendingNotice = undefined;
		return this.generation;
	}

	private disposePairing(): void {
		this.pairingAttempt += 1;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.pairingView.clearPairingQrImage(true);
	}

	private clearModalWidgets(): void {
		this.activeSelectList = undefined;
		this.activeConfirmBar = undefined;
		this.activeConfirmSpec = undefined;
		this.confirmWindow.reset();
	}

	private syncTimers(): void {
		if (this.disposed) return;
		const animating =
			this.view.kind === "loading" ||
			this.pendingNotice !== undefined ||
			(this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				(this.view.modal.phase === "starting" ||
					this.view.modal.phase === "ticket" ||
					this.view.modal.phase === "waiting"));

		if (animating) {
			this.unsubscribeAnimation ??= onAnimationTick(() => {
				if (!this.disposed) this.options.requestRender();
			});
		} else {
			this.stopAnimation();
		}

		// Relative timestamps / expiry countdowns only tick on screens that display them,
		// and stay off while `onAnimationTick` is already driving redraws.
		const needsClock =
			!animating &&
			this.view.kind === "online" &&
			((this.view.modal === undefined &&
				(this.selectedEntity.kind === "status" ||
					this.selectedEntity.kind === "device" ||
					this.selectedEntity.kind === "revoked")) ||
				(this.view.modal?.kind === "pairing" && isPairingTicketActive(this.view.modal)));

		if (needsClock) {
			if (!this.relativeTimer) {
				this.relativeTimer = setInterval(() => {
					if (!this.disposed && this.view.kind === "online") this.options.requestRender();
				}, RELATIVE_TICK_MS);
				this.relativeTimer.unref?.();
			}
		} else {
			this.stopRelativeTimer();
		}
	}

	private stopAnimation(): void {
		this.unsubscribeAnimation?.();
		this.unsubscribeAnimation = undefined;
	}

	private stopRelativeTimer(): void {
		if (this.relativeTimer) {
			clearInterval(this.relativeTimer);
			this.relativeTimer = undefined;
		}
	}

	private onDaemonEvent(event: ControlEvent): void {
		if (this.disposed) return;
		if (event.type === "keep_awake_changed" && this.view.kind === "online") {
			this.view = {
				...this.view,
				status: { ...this.view.status, keepAwake: event.keepAwake },
			};
			this.options.requestRender();
			return;
		}
		if (event.type === "daemon_shutdown") {
			this.nextGeneration();
			this.disposePairing();
			this.clearModalWidgets();
			this.view = {
				kind: "offline",
				snapshot: { kind: "offline", state: "not-running", error: "voltd shut down" },
			};
			this.offlineSelectedKey = "start";
			this.offlineWindow.reset();
			this.syncTimers();
			this.options.requestRender();
		}
	}

	// ============================================================================
	// Input & Wheel Handling
	// ============================================================================

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.disposed) return false;
		const { direction } = event;
		if (this.view.kind === "loading") return false;

		if (this.view.kind === "offline") {
			this.scrollOffline(direction * 3);
			this.options.requestRender();
			return true;
		}

		if (this.view.kind === "confirm-regenerate" || (this.view.kind === "online" && this.activeConfirmBar)) {
			this.scrollConfirmBody(direction * 3);
			this.options.requestRender();
			return true;
		}

		if (this.view.kind === "online" && this.view.modal !== undefined) {
			if (this.activeSelectList) {
				return this.activeSelectList.handleWheel(event);
			}
			if (this.view.modal.kind === "pairing") {
				this.pairingView.scroll(direction * 3);
				this.options.requestRender();
				return true;
			}
			return false;
		}

		// Online master-detail
		if (this.lastLayoutMode === "wide") {
			if (event.x <= this.lastDividerX) {
				this.wheelRail(direction, event.y - 1);
			} else {
				this.scrollDetail(direction * 3);
			}
		} else if (this.focusedPane === "rail") {
			this.wheelRail(direction, event.y - 1);
		} else {
			this.scrollDetail(direction * 3);
		}
		this.options.requestRender();
		return true;
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const kb = getKeybindings();

		if (kb.matches(data, "tui.select.cancel")) {
			this.handleCancel();
			return;
		}

		if (this.view.kind === "loading") return;

		if (this.view.kind === "confirm-regenerate") {
			this.handleConfirmInput(data);
			return;
		}

		if (this.view.kind === "offline") {
			if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.left")) {
				this.moveOfflineSelection(-1);
			} else if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.right")) {
				this.moveOfflineSelection(1);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.scrollOffline(-this.lastOfflinePageSize);
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.scrollOffline(this.lastOfflinePageSize);
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.activateOfflineSelection();
			} else if (kb.matches(data, "app.remote.refresh")) {
				void this.refresh();
				return;
			} else {
				return;
			}
			this.options.requestRender();
			return;
		}

		if (this.view.modal !== undefined) {
			this.handleModalInput(data);
			return;
		}

		// Online master-detail hotkeys
		const status = this.view.status;
		if (kb.matches(data, "app.remote.refresh")) {
			void this.refresh();
			return;
		}
		if (kb.matches(data, "app.remote.pair")) {
			if (supportsSafePairing(status) && status.workspaces.length > 0) {
				this.openAccessPicker();
				this.options.requestRender();
			}
			return;
		}
		if (kb.matches(data, "app.remote.keepAwake")) {
			void this.toggleKeepAwake();
			return;
		}
		if (kb.matches(data, "app.remote.checkRelay")) {
			if (relayAccessNeedsRecovery(status)) void this.checkRelayAccess();
			return;
		}
		if (kb.matches(data, "app.remote.revoke")) {
			this.triggerContextDestructiveAction();
			return;
		}

		// Pane focus switching
		if (kb.matches(data, "tui.focus.next") || kb.matches(data, "tui.focus.previous")) {
			if (this.focusedPane === "rail") this.enterDetailPane();
			else this.focusedPane = "rail";
			this.options.requestRender();
			return;
		}

		if (this.focusedPane === "rail") {
			if (kb.matches(data, "tui.select.up")) {
				this.moveRailSelection(-1);
			} else if (kb.matches(data, "tui.select.down")) {
				this.moveRailSelection(1);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.moveRailSelection(-Math.max(1, this.lastRailPageSize - 2));
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.moveRailSelection(Math.max(1, this.lastRailPageSize - 2));
			} else if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.confirm")) {
				this.enterDetailPane();
			} else {
				return;
			}
			this.options.requestRender();
			return;
		}

		// Detail pane focused
		if (kb.matches(data, "tui.select.left")) {
			this.focusedPane = "rail";
			this.options.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			this.moveDetailSelection(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.moveDetailSelection(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollDetail(-this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollDetail(this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.toggle")) {
			this.activateDetailSelection();
		} else {
			return;
		}
		this.options.requestRender();
	}

	private handleConfirmInput(data: string): void {
		const bar = this.activeConfirmBar;
		const spec = this.activeConfirmSpec;
		if (!bar || !spec) return;
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollConfirmBody(-this.lastConfirmPageSize);
			this.options.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollConfirmBody(this.lastConfirmPageSize);
			this.options.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.focus.previous")) {
			const nextId = bar.getSelectedId() === "cancel" ? "confirm" : "cancel";
			bar.setProps({ actions: spec.actions, selectedId: nextId });
			this.options.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.focus.next")) {
			const nextId = bar.getSelectedId() === "cancel" ? "confirm" : "cancel";
			bar.setProps({ actions: spec.actions, selectedId: nextId });
			this.options.requestRender();
			return;
		}
		bar.handleInput(data);
		this.options.requestRender();
	}

	private handleModalInput(data: string): void {
		if (this.view.kind !== "online" || !this.view.modal) return;
		const kb = getKeybindings();
		const modal = this.view.modal;

		if (this.activeConfirmBar) {
			this.handleConfirmInput(data);
			return;
		}

		if (this.activeSelectList) {
			this.activeSelectList.handleInput(data);
			this.options.requestRender();
			return;
		}

		if (modal.kind === "pairing") {
			if (isPairingTicketActive(modal) && kb.matches(data, "app.remote.copy")) {
				void this.copyPairingTicket();
				return;
			}
			if (isPairingTicketActive(modal) && kb.matches(data, "app.remote.toggleQr")) {
				this.togglePairingQrMode();
				this.options.requestRender();
				return;
			}
			const callbacks = this.pairingCallbacks();
			if (
				kb.matches(data, "tui.select.up") ||
				kb.matches(data, "tui.select.left") ||
				kb.matches(data, "tui.focus.previous")
			) {
				this.pairingView.moveSelection(-1, modal, callbacks);
			} else if (
				kb.matches(data, "tui.select.down") ||
				kb.matches(data, "tui.select.right") ||
				kb.matches(data, "tui.focus.next")
			) {
				this.pairingView.moveSelection(1, modal, callbacks);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.pairingView.pageScroll(-1);
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.pairingView.pageScroll(1);
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.pairingView.activateSelection(modal, callbacks);
				return;
			} else {
				return;
			}
			this.options.requestRender();
		}
	}

	private handleCancel(): void {
		if (this.view.kind === "confirm-regenerate") {
			this.clearModalWidgets();
			this.view = { kind: "offline", snapshot: this.view.snapshot };
			this.offlineSelectedKey = "regenerate-state";
			this.offlineWindow.reset();
			this.options.requestRender();
			return;
		}
		if (this.view.kind === "online" && this.view.modal !== undefined) {
			const modal = this.view.modal;
			this.clearModalWidgets();
			if (modal.kind === "confirm-credential-reset") {
				void this.refresh();
				return;
			}
			if (modal.kind === "confirm-recover") {
				this.view = {
					...this.view,
					modal: {
						kind: "pairing",
						workspaceName: modal.workspaceName,
						access: modal.access,
						phase: "failed",
						message: "Iroh endpoint unavailable",
						messageTone: "error",
						recoveryBackupPath: modal.backupPath,
						qrMode: "auto",
					},
				};
				this.pairingView.reset("pairing-recover");
				this.syncTimers();
				this.options.requestRender();
				return;
			}
			if (modal.kind === "workspace-picker") {
				this.openAccessPicker(undefined, modal.access);
				this.options.requestRender();
				return;
			}
			if (modal.kind === "pairing") {
				this.disposePairing();
				if (modal.phase === "completed") {
					void this.refresh(modal.message);
					return;
				}
			}
			this.view = { kind: "online", status: this.view.status };
			this.syncTimers();
			this.options.requestRender();
			return;
		}
		if (this.view.kind === "online" && this.lastLayoutMode !== "wide" && this.focusedPane === "detail") {
			this.focusedPane = "rail";
			this.options.requestRender();
			return;
		}
		this.options.onClose();
	}

	// ============================================================================
	// Modal & Entity Navigation Helpers
	// ============================================================================

	private triggerContextDestructiveAction(): void {
		if (this.view.kind !== "online" || this.view.modal !== undefined) return;
		const entity = this.selectedEntity;
		if (entity.kind === "device") {
			this.openConfirmModal({ kind: "confirm-revoke", clientNodeId: entity.clientNodeId });
		} else if (entity.kind === "revoked") {
			const client = this.view.status.revokedClients.find(
				(candidate) => candidate.clientNodeId === entity.clientNodeId,
			);
			if (client && client.rePairApprovedAtMs === undefined) {
				this.openConfirmModal({ kind: "confirm-repair", clientNodeId: client.clientNodeId });
			}
		} else if (entity.kind === "workspace") {
			this.openConfirmModal({ kind: "confirm-unregister", workspaceName: entity.name });
		}
	}

	private buildConfirmSpec(view: View): ConfirmDialogSpec | undefined {
		if (view.kind === "confirm-regenerate") {
			return buildConfirmRegenerateSpec(view.snapshot, () => void this.regenerateState());
		}
		if (view.kind !== "online" || !view.modal) return undefined;
		const modal = view.modal;
		switch (modal.kind) {
			case "confirm-revoke":
				return buildConfirmRevokeSpec(
					view.status,
					modal.clientNodeId,
					() => void this.revokeClient(modal.clientNodeId),
				);
			case "confirm-repair":
				return buildConfirmRepairSpec(
					view.status,
					modal.clientNodeId,
					() => void this.approveClientRepair(modal.clientNodeId),
				);
			case "confirm-full-access":
				return buildConfirmFullAccessSpec(
					view.status,
					modal.clientNodeId,
					() => void this.applyClientAccessPreset(modal.clientNodeId, "full"),
				);
			case "confirm-unregister":
				return buildConfirmUnregisterSpec(
					view.status,
					modal.workspaceName,
					() => void this.unregisterWorkspace(modal.workspaceName),
				);
			case "confirm-recover":
				return buildConfirmRecoverSpec(modal.backupPath, () => void this.recoverStateBackup(modal.backupPath));
			case "confirm-credential-reset":
				return buildConfirmCredentialResetSpec(view.status, modal.error, () => void this.resetRelayCredential());
			default:
				return undefined;
		}
	}

	private attachConfirmBar(spec: ConfirmDialogSpec): void {
		this.clearModalWidgets();
		this.activeConfirmSpec = spec;
		const bar = new ActionBar(TUI_SEMANTIC_THEME, { actions: spec.actions, selectedId: "cancel" });
		bar.focused = true;
		bar.onCancel = () => this.handleCancel();
		bar.onAction = (id) => {
			if (id === "cancel") this.handleCancel();
			else spec.onConfirm();
		};
		this.activeConfirmBar = bar;
	}

	private openConfirmModal(modal: OnlineModal): void {
		if (this.view.kind !== "online") return;
		const nextView: View = { ...this.view, modal };
		this.view = nextView;
		const spec = this.buildConfirmSpec(nextView);
		if (spec) this.attachConfirmBar(spec);
		this.syncTimers();
		this.options.requestRender();
	}

	private openRegenerateConfirm(): void {
		if (this.view.kind !== "offline") return;
		const nextView: View = { kind: "confirm-regenerate", snapshot: this.view.snapshot };
		this.view = nextView;
		const spec = this.buildConfirmSpec(nextView);
		if (spec) this.attachConfirmBar(spec);
		this.syncTimers();
		this.options.requestRender();
	}

	private openAccessPicker(notice?: string, initialAccess: IrohRemoteAccessPresetName = "coding"): void {
		if (this.view.kind !== "online") return;
		this.clearModalWidgets();
		this.view = {
			...this.view,
			modal: { kind: "access-picker", ...(notice === undefined ? {} : { notice }) },
		};
		const items: SelectItem[] = IROH_REMOTE_ACCESS_PRESET_NAMES.map((name) => ({
			value: name,
			label: ACCESS_PRESET_DETAILS[name].label,
			description: ACCESS_PRESET_DETAILS[name].description,
		}));
		const maxVisible = Math.min(10, Math.max(4, this.options.getTerminalRows() - 10));
		const list = new SelectList(items, maxVisible, getSelectListTheme(), {
			minPrimaryColumnWidth: 13,
			maxPrimaryColumnWidth: 15,
			requestRender: () => this.options.requestRender(),
		});
		const initialIdx = Math.max(0, IROH_REMOTE_ACCESS_PRESET_NAMES.indexOf(initialAccess));
		list.setSelectedIndex(initialIdx);
		list.onCancel = () => this.handleCancel();
		list.onSelect = (item) => {
			if (!isIrohRemoteAccessPresetName(item.value) || this.view.kind !== "online") return;
			if (this.view.status.workspaces.length === 1) {
				void this.beginPairing(this.view.status.workspaces[0]!.name, item.value);
			} else {
				this.openWorkspacePicker(item.value);
				this.options.requestRender();
			}
		};
		this.activeSelectList = list;
		this.syncTimers();
	}

	private openWorkspacePicker(access: IrohRemoteAccessPresetName): void {
		if (this.view.kind !== "online") return;
		this.clearModalWidgets();
		const status = this.view.status;
		this.view = { ...this.view, modal: { kind: "workspace-picker", access } };
		const currentWorkspace = resolveCurrentWorkspace(
			status,
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
		);
		const items: SelectItem[] = status.workspaces.map((ws) => {
			const suffixes: string[] = [];
			if (ws.name === currentWorkspace?.name) suffixes.push("current");
			if (ws.localOnly) suffixes.push("local-only");
			if (ws.toolsBlocked) suffixes.push("tools blocked");
			const safeName = sanitizeTerminalText(ws.name);
			return {
				value: ws.name,
				label: suffixes.length > 0 ? `${safeName} (${suffixes.join(", ")})` : safeName,
				description: sanitizeTerminalText(ws.path),
			};
		});
		const maxVisible = Math.min(12, Math.max(4, this.options.getTerminalRows() - 10));
		const list = new SelectList(items, maxVisible, getSelectListTheme(), {
			minPrimaryColumnWidth: 20,
			maxPrimaryColumnWidth: 32,
			requestRender: () => this.options.requestRender(),
		});
		const defaultIndex = currentWorkspace
			? Math.max(
					0,
					status.workspaces.findIndex((ws) => ws.name === currentWorkspace.name),
				)
			: 0;
		list.setSelectedIndex(defaultIndex);
		list.onCancel = () => this.handleCancel();
		list.onSelect = (item) => {
			void this.beginPairing(item.value, access);
		};
		this.activeSelectList = list;
		this.syncTimers();
	}

	private selectEntity(entity: SelectedEntity, focusDetail = false): void {
		const changed = entityKey(this.selectedEntity) !== entityKey(entity);
		this.selectedEntity = entity;
		if (changed) {
			this.detailWindow.reset();
			this.manualDetailScroll = entity.kind === "diagnostics";
			this.detailSelectedKey = this.defaultDetailKeyFor(entity);
		}
		if (focusDetail) this.focusedPane = "detail";
	}

	private enterDetailPane(): void {
		if (this.view.kind !== "online") return;
		this.focusedPane = "detail";
		if (!this.detailSelectedKey) {
			this.detailSelectedKey = this.defaultDetailKeyFor(this.selectedEntity);
		}
	}

	private defaultDetailKeyFor(entity: SelectedEntity): string {
		if (this.view.kind !== "online") return "";
		const status = this.view.status;
		if (entity.kind === "status") {
			if (relayAccessNeedsRecovery(status)) return "check-relay-access";
			if (supportsSafePairing(status) && status.workspaces.length > 0) return "pair";
			if (status.workspaces.length === 0) return "register-current";
			return "toggle-keep-awake";
		}
		if (entity.kind === "device") {
			const client = status.clients.find((c) => c.clientNodeId === entity.clientNodeId);
			const preset = client ? detectClientAccessPreset(client) : "coding";
			return `preset:${preset === "custom" ? "coding" : preset}`;
		}
		if (entity.kind === "revoked") {
			const client = status.revokedClients.find((c) => c.clientNodeId === entity.clientNodeId);
			return client?.rePairApprovedAtMs !== undefined ? "pair" : `approve-repair-open:${entity.clientNodeId}`;
		}
		if (entity.kind === "workspace") {
			return `unregister-open:${entity.name}`;
		}
		return "refresh";
	}

	private reconcileSelectedEntity(status: RemoteStatus): void {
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
	}

	private allRailEntities(status: RemoteStatus): SelectedEntity[] {
		const entities: SelectedEntity[] = [{ kind: "status" }];
		for (const client of status.clients) entities.push({ kind: "device", clientNodeId: client.clientNodeId });
		for (const client of status.revokedClients) entities.push({ kind: "revoked", clientNodeId: client.clientNodeId });
		for (const workspace of status.workspaces) entities.push({ kind: "workspace", name: workspace.name });
		entities.push({ kind: "diagnostics" });
		return entities;
	}

	private moveRailSelection(delta: number): void {
		if (this.view.kind !== "online") return;
		const entities = this.allRailEntities(this.view.status);
		const currentKey = entityKey(this.selectedEntity);
		const index = entities.findIndex((entity) => entityKey(entity) === currentKey);
		const next = Math.max(0, Math.min(entities.length - 1, (index < 0 ? 0 : index) + delta));
		this.selectEntity(entities[next]!);
	}

	private wheelRail(direction: -1 | 1, hoveredLocalRow: number): void {
		if (this.view.kind !== "online") return;
		const entities = this.allRailEntities(this.view.status);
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
				this.selectEntity(entities[result.selectedIndex]!);
			}
			return;
		}
		this.moveRailSelection(direction);
	}

	private detailActionCallbacks(): DetailActionCallbacks {
		return {
			onCheckRelay: () => void this.checkRelayAccess(),
			onOpenPairing: () => {
				this.openAccessPicker();
				this.options.requestRender();
			},
			onToggleKeepAwake: () => void this.toggleKeepAwake(),
			onRegisterCurrent: () => void this.registerCurrentWorkspace(),
			onOpenCredentialReset: () => this.openConfirmModal({ kind: "confirm-credential-reset" }),
			onRefresh: () => void this.refresh(),
			onApplyPreset: (clientNodeId, preset) => void this.applyClientAccessPreset(clientNodeId, preset),
			onOpenFullAccessConfirm: (clientNodeId) =>
				this.openConfirmModal({ kind: "confirm-full-access", clientNodeId }),
			onOpenRevoke: (clientNodeId) => this.openConfirmModal({ kind: "confirm-revoke", clientNodeId }),
			onOpenRepair: (clientNodeId) => this.openConfirmModal({ kind: "confirm-repair", clientNodeId }),
			onOpenUnregister: (workspaceName) => this.openConfirmModal({ kind: "confirm-unregister", workspaceName }),
		};
	}

	private pairingCallbacks(): PairingViewCallbacks {
		return {
			onCopyTicket: () => void this.copyPairingTicket(),
			onToggleQrMode: () => {
				this.togglePairingQrMode();
				this.options.requestRender();
			},
			onOpenRecover: (backupPath) => {
				if (this.view.kind !== "online" || this.view.modal?.kind !== "pairing") return;
				this.openConfirmModal({
					kind: "confirm-recover",
					workspaceName: this.view.modal.workspaceName,
					access: this.view.modal.access,
					backupPath,
				});
			},
			onCancel: () => this.handleCancel(),
			requestRender: () => this.options.requestRender(),
		};
	}

	private currentDetailSelectableRows(): DisplayRow[] {
		if (this.lastDetailRows.length > 0) {
			return this.lastDetailRows.filter((row) => row.key !== undefined);
		}
		if (this.view.kind !== "online") return [];
		return this.buildSelectedDetailRows(this.view.status, 80).filter((row) => row.key !== undefined);
	}

	private moveDetailSelection(delta: number): void {
		const selectable = this.currentDetailSelectableRows();
		if (selectable.length <= 1) {
			this.scrollDetail(delta * 3);
			return;
		}
		const index = selectable.findIndex((row) => row.key === this.detailSelectedKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.detailSelectedKey = selectable[next]!.key!;
		this.manualDetailScroll = false;
	}

	private scrollDetail(delta: number): void {
		const maxStart = Math.max(0, this.lastDetailRows.length - this.lastDetailPageSize);
		this.detailWindow.scrollTop = Math.max(0, Math.min(maxStart, this.detailWindow.scrollTop + delta));
		this.manualDetailScroll = true;
	}

	private activateDetailSelection(): void {
		const selectable = this.currentDetailSelectableRows();
		const match = selectable.find((row) => row.key === this.detailSelectedKey) ?? selectable[0];
		match?.onPress?.();
	}

	private offlineCallbacks() {
		return {
			onStart: () => void this.startDaemon(),
			onOpenRegenerate: () => this.openRegenerateConfirm(),
			onRefresh: () => void this.refresh(),
		};
	}

	private currentOfflineSelectableRows(): DisplayRow[] {
		if (this.lastOfflineRows.length > 0) {
			return this.lastOfflineRows.filter((row) => row.key !== undefined);
		}
		if (this.view.kind !== "offline") return [];
		return buildOfflineRows(this.view.snapshot, this.offlineCallbacks()).filter((row) => row.key !== undefined);
	}

	private moveOfflineSelection(delta: number): void {
		const selectable = this.currentOfflineSelectableRows();
		if (selectable.length === 0) return;
		const index = selectable.findIndex((row) => row.key === this.offlineSelectedKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.offlineSelectedKey = selectable[next]!.key!;
	}

	private scrollOffline(delta: number): void {
		const maxStart = Math.max(0, this.lastOfflineRows.length - this.lastOfflinePageSize);
		this.offlineWindow.scrollTop = Math.max(0, Math.min(maxStart, this.offlineWindow.scrollTop + delta));
	}

	private activateOfflineSelection(): void {
		const selectable = this.currentOfflineSelectableRows();
		const match = selectable.find((row) => row.key === this.offlineSelectedKey) ?? selectable[0];
		match?.onPress?.();
	}

	private scrollConfirmBody(delta: number): void {
		const maxStart = Math.max(0, this.lastConfirmBodyRows.length - this.lastConfirmPageSize);
		this.confirmWindow.scrollTop = Math.max(0, Math.min(maxStart, this.confirmWindow.scrollTop + delta));
	}

	// ============================================================================
	// Backend Actions
	// ============================================================================

	private applySnapshot(
		snapshot: RemoteControlSnapshot,
		notice?: { text: string; tone?: NoticeTone },
		options: { detailKey?: string; offlineError?: string } = {},
	): void {
		this.clearModalWidgets();
		if (snapshot.kind === "online") {
			this.reconcileSelectedEntity(snapshot.status);
			this.view = {
				kind: "online",
				status: snapshot.status,
				...(notice === undefined ? {} : { notice: notice.text }),
				...(notice?.tone === undefined ? {} : { noticeTone: notice.tone }),
			};
			this.detailSelectedKey = options.detailKey ?? this.defaultDetailKeyFor(this.selectedEntity);
			this.manualDetailScroll = this.selectedEntity.kind === "diagnostics" || notice !== undefined;
		} else {
			const nextSnapshot =
				options.offlineError === undefined ? snapshot : { ...snapshot, error: options.offlineError };
			this.view = { kind: "offline", snapshot: nextSnapshot };
			this.offlineSelectedKey = nextSnapshot.invalidState ? "regenerate-state" : "start";
		}
		this.railWindow.reset();
		this.detailWindow.reset();
		this.offlineWindow.reset();
		this.syncTimers();
		this.options.requestRender();
	}

	private async refresh(notice?: string, noticeTone?: NoticeTone): Promise<void> {
		const generation = this.nextGeneration();
		this.disposePairing();
		this.clearModalWidgets();
		this.view = { kind: "loading", label: "Refreshing remote access…" };
		this.syncTimers();
		this.options.requestRender();
		const snapshot = await this.backend.load(this.options.getCurrentSessionId());
		if (this.disposed || generation !== this.generation) return;
		this.applySnapshot(snapshot, notice === undefined ? undefined : { text: notice, tone: noticeTone });
	}

	private async runMutation(options: {
		loadingLabel: string;
		action: () => Promise<{ notice?: string; noticeTone?: NoticeTone; resetEntityToStatus?: boolean }>;
		errorPrefix?: string;
		onlineFallbackNotice?: string;
		onErrorDetailKey?: string;
		offlineOnError?: (error: unknown) => Extract<RemoteControlSnapshot, { kind: "offline" }>;
	}): Promise<void> {
		const generation = this.nextGeneration();
		this.clearModalWidgets();
		this.view = { kind: "loading", label: options.loadingLabel };
		this.syncTimers();
		this.options.requestRender();
		try {
			const result = await options.action();
			if (this.disposed || generation !== this.generation) return;
			if (result.resetEntityToStatus) this.selectedEntity = { kind: "status" };
			await this.refresh(result.notice, result.noticeTone);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const message = error instanceof Error ? error.message : String(error);
			if (options.offlineOnError) {
				this.applySnapshot(options.offlineOnError(error));
				return;
			}
			const snapshot = await this.backend.load(this.options.getCurrentSessionId());
			if (this.disposed || generation !== this.generation) return;
			if (snapshot.kind === "online") {
				const notice = options.onlineFallbackNotice
					? { text: options.onlineFallbackNotice, tone: "success" as NoticeTone }
					: {
							text: options.errorPrefix ? `${options.errorPrefix}: ${message}` : message,
							tone: "error" as NoticeTone,
						};
				this.applySnapshot(snapshot, notice, { detailKey: options.onErrorDetailKey });
			} else {
				this.applySnapshot(snapshot, undefined, {
					offlineError: options.errorPrefix ? `${options.errorPrefix}: ${message}` : message,
				});
			}
		}
	}

	private startDaemon(): Promise<void> {
		return this.runMutation({
			loadingLabel: "Starting voltd…",
			action: async () => {
				await this.backend.startDaemon();
				return { notice: "Daemon started" };
			},
			offlineOnError: (error) => ({
				kind: "offline",
				state: "not-running",
				error: error instanceof Error ? error.message : String(error),
			}),
		});
	}

	private regenerateState(): Promise<void> {
		return this.runMutation({
			loadingLabel: "Backing up and regenerating daemon state…",
			action: async () => {
				const result = await this.backend.regenerateState();
				await this.backend.startDaemon();
				return {
					notice: `Daemon state regenerated; backup saved to ${result.backupPath} · new Iroh identity created`,
				};
			},
			onlineFallbackNotice: "Daemon state was regenerated",
		});
	}

	private recoverStateBackup(backupPath: string): Promise<void> {
		return this.runMutation({
			loadingLabel: "Stopping voltd and recovering daemon state…",
			action: async () => {
				const result = await this.backend.recoverStateBackup(backupPath);
				return {
					notice: result.preservedIdentity
						? "Recovered daemon state and preserved the Iroh identity"
						: "Recovered daemon state with a new Iroh identity; pair phones again",
				};
			},
			errorPrefix: "State recovery failed",
		});
	}

	private registerCurrentWorkspace(): Promise<void> {
		const currentPath = this.options.getCurrentWorkspacePath();
		return this.runMutation({
			loadingLabel: "Registering current directory…",
			action: async () => {
				const workspace = await this.backend.registerCurrentWorkspace(currentPath);
				return {
					notice: `Registered directory: ${workspace.path} (workspace ${workspace.name}). Current conversation unchanged.`,
				};
			},
			errorPrefix: "Workspace registration failed",
			onErrorDetailKey: "register-current",
		});
	}

	private unregisterWorkspace(name: string): Promise<void> {
		return this.runMutation({
			loadingLabel: `Unregistering workspace ${name}…`,
			action: async () => {
				await this.backend.unregisterWorkspace(name);
				return { notice: `Unregistered workspace ${name}.`, resetEntityToStatus: true };
			},
			errorPrefix: "Unregister failed",
		});
	}

	private revokeClient(clientNodeId: string): Promise<void> {
		return this.runMutation({
			loadingLabel: "Revoking device…",
			action: async () => {
				await this.backend.revokeClient(clientNodeId);
				return { notice: `Revoked ${abbreviatedId(clientNodeId, 20)}`, resetEntityToStatus: true };
			},
			errorPrefix: "Revoke failed",
		});
	}

	private approveClientRepair(clientNodeId: string): Promise<void> {
		return this.runMutation({
			loadingLabel: "Allowing device to re-pair…",
			action: async () => {
				await this.backend.approveClientRepair(clientNodeId);
				return { notice: "Re-pair approved. Choose Pair a phone and scan a fresh QR." };
			},
			errorPrefix: "Repair approval failed",
		});
	}

	private async toggleKeepAwake(): Promise<void> {
		if (this.view.kind !== "online") return;
		const nextEnabled = !this.view.status.keepAwake.enabled;
		const generation = this.nextGeneration();
		this.pendingNotice = nextEnabled ? "Enabling keep-awake…" : "Disabling keep-awake…";
		this.syncTimers();
		this.options.requestRender();
		try {
			const keepAwake = await this.backend.setKeepAwake(nextEnabled);
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					status: { ...this.view.status, keepAwake },
					notice:
						keepAwake.state === "active"
							? `Keep-awake enabled${keepAwake.method ? ` (${keepAwake.method})` : ""}.`
							: keepAwake.state === "degraded"
								? `Keep-awake degraded${keepAwake.reason ? `: ${keepAwake.reason}` : "."}`
								: "Keep-awake disabled.",
					noticeTone: keepAwake.state === "degraded" ? "warning" : "success",
				};
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					notice: `Keep-awake update failed: ${error instanceof Error ? error.message : String(error)}`,
					noticeTone: "error",
				};
			}
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async applyClientAccessPreset(clientNodeId: string, preset: IrohRemoteAccessPresetName): Promise<void> {
		if (this.view.kind !== "online") return;
		if (this.accessUpdateGeneration === this.generation && this.pendingNotice !== undefined) return;
		const client = this.view.status.clients.find((candidate) => candidate.clientNodeId === clientNodeId);
		if (!client) return;
		const generation = this.nextGeneration();
		this.accessUpdateGeneration = generation;
		this.clearModalWidgets();
		const label = ACCESS_PRESET_DETAILS[preset].label;
		this.view = { kind: "online", status: this.view.status };
		this.pendingNotice = `Applying ${label} preset…`;
		this.syncTimers();
		this.options.requestRender();
		try {
			const updated = await this.backend.updateClientAccess(clientNodeId, client.rpcGrant.revision, preset);
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					status: {
						...this.view.status,
						clients: this.view.status.clients.map((entry) =>
							entry.clientNodeId === clientNodeId ? updated : entry,
						),
					},
					notice: `Updated ${updated.label || "Unnamed phone"} to ${label} (rev ${updated.rpcGrant.revision}).`,
					noticeTone: "success",
				};
				this.detailSelectedKey = `preset:${preset}`;
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			const isConflict = error instanceof RemoteControlRequestError && error.code === "revision_conflict";
			const snapshot = await this.backend.load(this.options.getCurrentSessionId());
			if (this.disposed || generation !== this.generation) return;
			if (snapshot.kind === "online") {
				const refreshed = snapshot.status.clients.find((c) => c.clientNodeId === clientNodeId);
				this.applySnapshot(snapshot, {
					text: isConflict
						? `Device permissions changed elsewhere; refreshed${refreshed ? ` to rev ${refreshed.rpcGrant.revision}` : ""}. Apply again if needed.`
						: `Access update failed: ${error instanceof Error ? error.message : String(error)}`,
					tone: isConflict ? "warning" : "error",
				});
				return;
			}
			this.applySnapshot(snapshot);
			return;
		} finally {
			if (this.accessUpdateGeneration === generation) this.accessUpdateGeneration = undefined;
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async beginPairing(workspaceName: string, access: IrohRemoteAccessPresetName): Promise<void> {
		if (this.view.kind !== "online") return;
		this.nextGeneration();
		this.disposePairing();
		this.clearModalWidgets();
		const pairingAttempt = this.pairingAttempt;
		this.pairingView.reset("pairing-back");
		this.view = {
			...this.view,
			notice: undefined,
			noticeTone: undefined,
			modal: {
				kind: "pairing",
				workspaceName,
				access,
				phase: "starting",
				qrMode: "auto",
			},
		};
		this.syncTimers();
		this.options.requestRender();
		try {
			const handle = await this.backend.beginPairing(workspaceName, access, (event) =>
				this.onPairingProgress(event, pairingAttempt),
			);
			if (
				this.disposed ||
				pairingAttempt !== this.pairingAttempt ||
				this.view.kind !== "online" ||
				this.view.modal?.kind !== "pairing" ||
				this.view.modal.workspaceName !== workspaceName ||
				this.view.modal.access !== access
			) {
				handle.dispose();
				return;
			}
			if (this.view.modal.phase === "completed" || this.view.modal.phase === "failed") {
				handle.dispose();
			} else {
				this.pairingHandle = handle;
			}
		} catch (error) {
			const recoveryBackup =
				error instanceof RemoteControlRequestError && error.code === "iroh_unavailable"
					? await this.backend.findRecoveryBackup()
					: undefined;
			if (
				this.disposed ||
				pairingAttempt !== this.pairingAttempt ||
				this.view.kind !== "online" ||
				this.view.modal?.kind !== "pairing"
			) {
				return;
			}
			this.view = {
				...this.view,
				modal: {
					...this.view.modal,
					phase: "failed",
					ticket: undefined,
					message: error instanceof Error ? error.message : String(error),
					messageTone: "error",
					...(recoveryBackup === undefined ? {} : { recoveryBackupPath: recoveryBackup.path }),
				},
			};
			this.pairingView.setSelectedKey(recoveryBackup === undefined ? "pairing-back" : "pairing-recover");
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private onPairingProgress(event: PairingProgress, pairingAttempt: number): void {
		if (
			this.disposed ||
			pairingAttempt !== this.pairingAttempt ||
			this.view.kind !== "online" ||
			this.view.modal?.kind !== "pairing"
		) {
			return;
		}
		const modal = this.view.modal;
		if (event.phase === "ticket" && event.ticket) {
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "ticket",
					ticket: event.ticket,
					...(event.relayAccessUnavailable === undefined
						? {}
						: { relayAccessUnavailable: event.relayAccessUnavailable }),
				},
			};
			this.pairingView.setSelectedKey("pairing-copy");
		} else if (event.phase === "waiting") {
			this.view = { ...this.view, modal: { ...modal, phase: "waiting" } };
		} else if (event.phase === "completed") {
			this.pairingView.clearPairingQrImage(true);
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "completed",
					ticket: undefined,
					message: `Paired ${event.clientNodeId ? abbreviatedId(event.clientNodeId, 20) : "device"}`,
					messageTone: "success",
					qrMode: "details",
				},
			};
			this.pairingView.setSelectedKey("pairing-back");
			this.pairingHandle?.dispose();
			this.pairingHandle = undefined;
		} else if (event.phase === "failed") {
			this.pairingView.clearPairingQrImage(true);
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "failed",
					ticket: undefined,
					message: event.error ?? "Pairing failed",
					messageTone: "error",
					qrMode: "details",
				},
			};
			this.pairingView.setSelectedKey("pairing-back");
			this.pairingHandle?.dispose();
			this.pairingHandle = undefined;
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async copyPairingTicket(): Promise<void> {
		if (
			this.view.kind !== "online" ||
			this.view.modal?.kind !== "pairing" ||
			!isPairingTicketActive(this.view.modal)
		) {
			return;
		}
		const pairingAttempt = this.pairingAttempt;
		const ticket = this.view.modal.ticket;
		try {
			await this.options.copyText(ticket);
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				isPairingTicketActive(this.view.modal) &&
				this.view.modal.ticket === ticket
			) {
				this.view = {
					...this.view,
					modal: { ...this.view.modal, message: "Pairing ticket copied", messageTone: "success" },
				};
			}
		} catch (error) {
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				isPairingTicketActive(this.view.modal) &&
				this.view.modal.ticket === ticket
			) {
				this.view = {
					...this.view,
					modal: {
						...this.view.modal,
						message: error instanceof Error ? error.message : String(error),
						messageTone: "error",
					},
				};
			}
		}
		if (!this.disposed) this.options.requestRender();
	}

	private togglePairingQrMode(): void {
		if (
			this.view.kind !== "online" ||
			this.view.modal?.kind !== "pairing" ||
			!isPairingTicketActive(this.view.modal)
		) {
			return;
		}
		const nextMode = this.view.modal.qrMode === "auto" ? "details" : "auto";
		if (nextMode === "details") this.pairingView.clearPairingQrImage();
		this.view = { ...this.view, modal: { ...this.view.modal, qrMode: nextMode } };
		this.pairingView.resetScroll();
	}

	private async resetRelayCredential(): Promise<void> {
		if (this.view.kind !== "online" || this.view.modal?.kind !== "confirm-credential-reset") return;
		const status = this.view.status;
		const generation = this.nextGeneration();
		this.disposePairing();
		this.clearModalWidgets();
		this.view = { kind: "loading", label: "Resetting relay credentials…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.resetRelayCredential();
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.backend.load(this.options.getCurrentSessionId());
			if (this.disposed || generation !== this.generation) return;
			if (snapshot.kind === "offline") {
				this.applySnapshot(snapshot);
				this.offlineSelectedKey = "refresh";
				return;
			}
			this.reconcileSelectedEntity(snapshot.status);
			if (supportsSafePairing(snapshot.status) && snapshot.status.workspaces.length > 0) {
				this.view = { kind: "online", status: snapshot.status };
				this.openAccessPicker("Relay credentials reset. Choose access for the new phone.");
				this.options.requestRender();
			} else {
				this.selectedEntity = { kind: "status" };
				this.applySnapshot(
					snapshot,
					{
						text:
							snapshot.status.relayEnvironment?.move === "restart"
								? "Relay credentials reset. Restart the daemon, then pair a phone."
								: "Relay credentials reset. Register a workspace or restore phone transport, then pair a phone.",
					},
					{ detailKey: snapshot.status.workspaces.length === 0 ? "register-current" : "refresh" },
				);
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const nextView: View = {
				kind: "online",
				status,
				modal: {
					kind: "confirm-credential-reset",
					error: `Reset failed: ${error instanceof Error ? error.message : String(error)}`,
				},
			};
			this.view = nextView;
			const spec = this.buildConfirmSpec(nextView);
			if (spec) this.attachConfirmBar(spec);
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async checkRelayAccess(): Promise<void> {
		if (this.view.kind !== "online") return;
		const generation = this.nextGeneration();
		this.clearModalWidgets();
		this.view = { kind: "loading", label: "Checking relay access…" };
		this.syncTimers();
		this.options.requestRender();
		let checkError: unknown;
		try {
			await this.backend.checkRelayAccess();
		} catch (error) {
			checkError = error;
		}
		if (this.disposed || generation !== this.generation) return;
		const snapshot = await this.backend.load(this.options.getCurrentSessionId());
		if (this.disposed || generation !== this.generation) return;
		if (snapshot.kind === "offline") {
			this.applySnapshot(snapshot);
			return;
		}
		const state = snapshot.status.relayCredential?.state;
		const notice: { text: string; tone: NoticeTone } | undefined =
			checkError !== undefined
				? {
						text: `Relay access check failed: ${checkError instanceof Error ? checkError.message : String(checkError)}`,
						tone: "error",
					}
				: state === "active"
					? { text: "Relay access restored. Paired phones can reconnect.", tone: "success" }
					: state === "subscription_inactive"
						? {
								text: "Volt Pro is still inactive. If you just renewed, Apple can take a few minutes to confirm; Volt keeps checking automatically.",
								tone: "warning",
							}
						: state === "expired"
							? {
									text: "Relay access is still expired. Volt keeps retrying automatically.",
									tone: "warning",
								}
							: undefined;
		this.selectedEntity = { kind: "status" };
		this.applySnapshot(snapshot, notice, {
			detailKey: relayAccessNeedsRecovery(snapshot.status)
				? "check-relay-access"
				: this.defaultDetailKeyFor({ kind: "status" }),
		});
	}

	// ============================================================================
	// Rendering
	// ============================================================================

	render(width: number): RenderFrame {
		const safeWidth = Math.max(20, width);
		const safeHeight = Math.max(8, this.options.getTerminalRows());
		const tiny = safeWidth < 40 || safeHeight < 14;
		this.lastLayoutMode = tiny ? "tiny" : safeWidth >= WIDE_SPLIT_MIN_WIDTH ? "wide" : "narrow";

		if (this.view.kind !== "online" || this.view.modal?.kind !== "pairing") {
			this.pairingView.clearPairingQrImage();
		}

		if (this.view.kind === "loading") {
			return this.renderLoading(safeWidth, safeHeight, tiny, this.view.label);
		}
		if (this.view.kind === "offline") {
			return this.renderOffline(safeWidth, safeHeight, tiny, this.view.snapshot);
		}
		if (this.view.kind === "confirm-regenerate") {
			return this.renderConfirmDialog(safeWidth, safeHeight, tiny);
		}
		if (this.view.modal !== undefined) {
			if (this.view.modal.kind === "pairing") {
				return this.pairingView.render(safeWidth, safeHeight, tiny, this.view.modal, this.pairingCallbacks());
			}
			if (this.view.modal.kind === "access-picker" || this.view.modal.kind === "workspace-picker") {
				return this.renderSelectModal(safeWidth, safeHeight, tiny, this.view.modal);
			}
			return this.renderConfirmDialog(safeWidth, safeHeight, tiny);
		}

		if (this.lastLayoutMode === "wide") {
			return this.renderWideMasterDetail(safeWidth, safeHeight);
		}
		return this.renderNarrowMasterDetail(safeWidth, safeHeight, tiny);
	}

	private renderLoading(width: number, height: number, tiny: boolean, label: string): RenderFrame {
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const bodyFrame = createRenderFrame([
			"",
			`  ${theme.fg("accent", currentSpinnerFrame())} ${theme.fg("text", sanitizeTerminalText(label))}`,
		]);
		const footerFrame = buildInlineRow(
			[makeFooterButton(primaryKeyText("tui.select.cancel"), "Close", () => this.options.onClose())],
			contentWidth,
		);
		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title: "Remote Access",
			rightLabel: "Working…",
			rightTone: "muted",
			bodyFrame,
			footerFrame,
		});
	}

	private renderOffline(
		width: number,
		height: number,
		tiny: boolean,
		snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
	): RenderFrame {
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const footerItems: InlineRowItem[] = [
			makeFooterButton(primaryKeyText("app.remote.refresh"), "Refresh", () => void this.refresh()),
			makeFooterButton(primaryKeyText("tui.select.cancel"), "Close", () => this.options.onClose()),
		];
		const footerFrame = tiny
			? buildInlineRow(footerItems, contentWidth)
			: sliceRenderFrame(wrapInlineRows(footerItems, contentWidth), 0, 2);
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const rows = expandWrappedRows(buildOfflineRows(snapshot, this.offlineCallbacks()), contentWidth);
		this.lastOfflineRows = rows;
		this.lastOfflinePageSize = bodyHeight;

		const bodyFrame = renderRowListFrame({
			rows,
			width: contentWidth,
			height: bodyHeight,
			window: this.offlineWindow,
			selectedKey: this.offlineSelectedKey,
			activePane: true,
			manualScroll: false,
			onRowPress: (row) => {
				if (row.key) this.offlineSelectedKey = row.key;
				row.onPress?.();
				this.options.requestRender();
			},
			onRowHover: (row) => {
				if (row.key && row.key !== this.offlineSelectedKey) {
					this.offlineSelectedKey = row.key;
					this.options.requestRender();
				}
			},
		});

		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title: "Remote Access",
			rightLabel: `Offline · ${snapshot.state}`,
			rightTone: "warning",
			bodyFrame,
			footerFrame,
		});
	}

	private renderConfirmDialog(width: number, height: number, tiny: boolean): RenderFrame {
		const spec = this.activeConfirmSpec ?? this.buildConfirmSpec(this.view);
		if (!spec) {
			return createRenderFrame([]);
		}
		if (!this.activeConfirmBar) this.attachConfirmBar(spec);
		const bar = this.activeConfirmBar!;
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const footerItems: InlineRowItem[] = [
			makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel", () => this.handleCancel()),
		];
		const footerFrame = buildInlineRow(footerItems, contentWidth);
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const actionFrame = bar.render(contentWidth);
		const textHeight = Math.max(1, bodyHeight - actionFrame.lines.length - 1);
		const wrappedBody = expandWrappedRows(spec.bodyRows, contentWidth);
		this.lastConfirmBodyRows = wrappedBody;
		this.lastConfirmPageSize = textHeight;

		const textFrame = renderRowListFrame({
			rows: wrappedBody,
			width: contentWidth,
			height: textHeight,
			window: this.confirmWindow,
			selectedKey: "",
			activePane: false,
			manualScroll: true,
			onRowPress: () => {},
		});

		const bodyFrame = concatRenderFrames([textFrame, createRenderFrame([""]), actionFrame]);
		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title: spec.title,
			rightLabel: "Confirm",
			rightTone: spec.tone,
			bodyFrame,
			footerFrame,
		});
	}

	private renderSelectModal(
		width: number,
		height: number,
		tiny: boolean,
		modal: Extract<OnlineModal, { kind: "access-picker" | "workspace-picker" }>,
	): RenderFrame {
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const introRows: DisplayRow[] =
			modal.kind === "access-picker"
				? [
						{ text: "PAIR A PHONE · ACCESS", tone: "accent" },
						...(modal.notice ? [{ text: modal.notice, tone: "success" as const, wrap: true }] : []),
						{
							text: "Choose what this phone may do before creating a one-time pairing ticket.",
							tone: "muted",
							wrap: true,
						},
					]
				: [
						{
							text: `PAIR A PHONE · ${ACCESS_PRESET_DETAILS[modal.access].label}`,
							tone: "accent",
						},
						{ text: "Choose the phone's initial workspace.", tone: "muted", wrap: true },
					];
		const wrappedIntro = expandWrappedRows(introRows, contentWidth);
		const introFrame = renderRowListFrame({
			rows: wrappedIntro,
			width: contentWidth,
			height: wrappedIntro.length,
			window: new ListWindow(),
			selectedKey: "",
			activePane: false,
			manualScroll: true,
			onRowPress: () => {},
		});
		const listFrame = this.activeSelectList ? this.activeSelectList.render(contentWidth) : createRenderFrame([]);
		const captionRows: DisplayRow[] =
			modal.kind === "access-picker"
				? [
						{ text: "" },
						{
							text: `Full access — ${ACCESS_PRESET_DETAILS.full.description}`,
							tone: "warning",
							wrap: true,
						},
					]
				: [];
		const wrappedCaption = expandWrappedRows(captionRows, contentWidth);
		const captionFrame =
			wrappedCaption.length > 0
				? renderRowListFrame({
						rows: wrappedCaption,
						width: contentWidth,
						height: wrappedCaption.length,
						window: new ListWindow(),
						selectedKey: "",
						activePane: false,
						manualScroll: true,
						onRowPress: () => {},
					})
				: createRenderFrame([]);
		const bodyFrame = concatRenderFrames([introFrame, createRenderFrame([""]), listFrame, captionFrame]);

		const footerItems: InlineRowItem[] = [
			makeFooterButton(
				primaryKeyText("tui.select.cancel"),
				modal.kind === "workspace-picker" ? "Back" : "Cancel",
				() => this.handleCancel(),
			),
		];
		const footerFrame = buildInlineRow(footerItems, contentWidth);

		return wrapBorderedFrame({
			width,
			height,
			tiny,
			title: modal.kind === "access-picker" ? "Pair a Phone · Access" : "Pair a Phone · Workspace",
			rightLabel: modal.kind === "access-picker" ? "Step 1 of 2" : "Step 2 of 2",
			rightTone: "muted",
			bodyFrame,
			footerFrame,
		});
	}

	private renderWideMasterDetail(width: number, height: number): RenderFrame {
		if (this.view.kind !== "online") return createRenderFrame([]);
		const status = this.view.status;
		const contentWidth = Math.max(1, width - 4);
		const footerFrame = this.renderMasterDetailFooter(status, contentWidth, false);
		const bodyHeight = Math.max(1, height - 3 - footerFrame.lines.length);
		const railWidth = RAIL_WIDTH;
		const dividerWidth = 3;
		const detailWidth = Math.max(1, contentWidth - railWidth - dividerWidth);
		this.lastDividerX = 2 + railWidth + 1;

		const railRows = buildRailRows(
			status,
			railWidth,
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
			(entity) => {
				this.selectEntity(entity, false);
				this.focusedPane = "rail";
			},
		);
		this.lastRailRows = railRows;
		this.lastRailPageSize = bodyHeight;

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
				this.options.requestRender();
			},
			onRowHover: (row) => {
				if (row.onPress && row.key !== entityKey(this.selectedEntity)) {
					row.onPress();
					this.options.requestRender();
				}
			},
		});

		const detailFrame = this.renderDetailPaneFrame(status, detailWidth, bodyHeight);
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

	private renderNarrowMasterDetail(width: number, height: number, tiny: boolean): RenderFrame {
		if (this.view.kind !== "online") return createRenderFrame([]);
		const status = this.view.status;
		const contentWidth = tiny ? width : Math.max(1, width - 4);
		const footerFrame = this.renderMasterDetailFooter(status, contentWidth, tiny);
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		if (this.focusedPane === "rail") {
			const bannerRows = expandWrappedRows(this.buildNarrowTopBanner(status), contentWidth);
			const listHeight = Math.max(1, bodyHeight - bannerRows.length);
			const railRows = buildRailRows(
				status,
				contentWidth,
				this.options.getCurrentWorkspaceName(),
				this.options.getCurrentWorkspacePath(),
				(entity) => this.selectEntity(entity, true),
			);
			this.lastRailRows = railRows;
			this.lastRailPageSize = listHeight;

			const bannerFrame =
				bannerRows.length > 0
					? renderRowListFrame({
							rows: bannerRows,
							width: contentWidth,
							height: bannerRows.length,
							window: new ListWindow(),
							selectedKey: "",
							activePane: false,
							manualScroll: true,
							onRowPress: () => {},
						})
					: createRenderFrame([]);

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
					this.options.requestRender();
				},
				onRowHover: (row) => {
					if (row.key && row.key !== entityKey(this.selectedEntity)) {
						// Move highlight on hover without drilling in until clicked.
						const entities = this.allRailEntities(status);
						const hovered = entities.find((entity) => entityKey(entity) === row.key);
						if (hovered) {
							this.selectEntity(hovered, false);
							this.options.requestRender();
						}
					}
				},
			});

			const bodyFrame = bannerRows.length > 0 ? concatRenderFrames([bannerFrame, railFrame]) : railFrame;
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

		const detailFrame = this.renderDetailPaneFrame(status, contentWidth, bodyHeight);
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

	private renderDetailPaneFrame(status: RemoteStatus, width: number, height: number): RenderFrame {
		const rawRows: DisplayRow[] = [];
		if (this.pendingNotice) {
			rawRows.push({ text: `${currentSpinnerFrame()} ${this.pendingNotice}`, tone: "accent", wrap: true });
			rawRows.push({ text: "" });
		} else if (this.view.kind === "online" && this.view.notice) {
			rawRows.push({ text: this.view.notice, tone: this.view.noticeTone ?? "success", wrap: true });
			rawRows.push({ text: "" });
		}
		for (const row of this.buildSelectedDetailRows(status, width)) rawRows.push(row);

		const wrapped = expandWrappedRows(rawRows, width);
		this.lastDetailRows = wrapped;
		this.lastDetailPageSize = height;

		const selectableKeys = new Set(wrapped.filter((row) => row.key !== undefined).map((row) => row.key!));
		if (selectableKeys.size > 0 && !selectableKeys.has(this.detailSelectedKey)) {
			const fallback = this.defaultDetailKeyFor(this.selectedEntity);
			this.detailSelectedKey = selectableKeys.has(fallback)
				? fallback
				: (wrapped.find((row) => row.key !== undefined)?.key ?? "");
		}

		return padFrameToHeight(
			renderRowListFrame({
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
					if (row.key) this.detailSelectedKey = row.key;
					row.onPress?.();
					this.options.requestRender();
				},
				onRowHover: (row) => {
					if (this.focusedPane === "detail" && row.key && row.key !== this.detailSelectedKey) {
						this.detailSelectedKey = row.key;
						this.options.requestRender();
					}
				},
			}),
			height,
		);
	}

	private buildSelectedDetailRows(status: RemoteStatus, width: number): DisplayRow[] {
		const callbacks = this.detailActionCallbacks();
		if (this.selectedEntity.kind === "status") {
			return buildStatusDetailRows(
				status,
				width,
				this.options.getCurrentSessionId(),
				this.options.getCurrentWorkspacePath(),
				callbacks,
			);
		}
		if (this.selectedEntity.kind === "device") {
			const clientNodeId = this.selectedEntity.clientNodeId;
			const client = status.clients.find((c) => c.clientNodeId === clientNodeId);
			if (!client) {
				return buildStatusDetailRows(
					status,
					width,
					this.options.getCurrentSessionId(),
					this.options.getCurrentWorkspacePath(),
					callbacks,
				);
			}
			return buildDeviceDetailRows(status, client, width, this.detailSelectedKey, callbacks);
		}
		if (this.selectedEntity.kind === "revoked") {
			const clientNodeId = this.selectedEntity.clientNodeId;
			const client = status.revokedClients.find((c) => c.clientNodeId === clientNodeId);
			if (!client) {
				return buildStatusDetailRows(
					status,
					width,
					this.options.getCurrentSessionId(),
					this.options.getCurrentWorkspacePath(),
					callbacks,
				);
			}
			return buildRevokedDetailRows(status, client, callbacks);
		}
		if (this.selectedEntity.kind === "workspace") {
			const workspaceName = this.selectedEntity.name;
			const workspace = status.workspaces.find((w) => w.name === workspaceName);
			if (!workspace) {
				return buildStatusDetailRows(
					status,
					width,
					this.options.getCurrentSessionId(),
					this.options.getCurrentWorkspacePath(),
					callbacks,
				);
			}
			return buildWorkspaceDetailRows(
				status,
				workspace,
				this.options.getCurrentWorkspaceName(),
				this.options.getCurrentWorkspacePath(),
				callbacks,
			);
		}
		return buildDiagnosticsDetailRows(
			status,
			width,
			this.options.getCurrentSessionId(),
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
			callbacks,
		);
	}

	private buildNarrowTopBanner(status: RemoteStatus): DisplayRow[] {
		const rows: DisplayRow[] = [];
		if (this.pendingNotice) {
			rows.push({ text: `${currentSpinnerFrame()} ${this.pendingNotice}`, tone: "accent", wrap: true });
		} else if (this.view.kind === "online" && this.view.notice) {
			rows.push({ text: this.view.notice, tone: this.view.noticeTone ?? "success", wrap: true });
		}
		if (relayAccessNeedsRecovery(status) && status.relayCredential) {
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

	private renderMasterDetailFooter(status: RemoteStatus, width: number, tiny: boolean): RenderFrame {
		const items: InlineRowItem[] = [];
		if (supportsSafePairing(status) && status.workspaces.length > 0) {
			items.push(
				makeFooterButton(primaryKeyText("app.remote.pair"), "Pair", () => {
					this.openAccessPicker();
					this.options.requestRender();
				}),
			);
		}
		if (relayAccessNeedsRecovery(status)) {
			items.push(
				makeFooterButton(
					primaryKeyText("app.remote.checkRelay"),
					"Check relay",
					() => void this.checkRelayAccess(),
				),
			);
		}
		const keepAwake = formatKeepAwakeSummary(status.keepAwake);
		items.push(
			makeFooterButton(
				primaryKeyText("app.remote.keepAwake"),
				`Awake: ${keepAwake.short}`,
				() => void this.toggleKeepAwake(),
			),
		);
		if (this.selectedEntity.kind === "device") {
			items.push(
				makeFooterButton(primaryKeyText("app.remote.revoke"), "Revoke", () =>
					this.triggerContextDestructiveAction(),
				),
			);
		} else if (this.selectedEntity.kind === "revoked") {
			const revokedId = this.selectedEntity.clientNodeId;
			const client = status.revokedClients.find((c) => c.clientNodeId === revokedId);
			if (client && client.rePairApprovedAtMs === undefined) {
				items.push(
					makeFooterButton(primaryKeyText("app.remote.revoke"), "Re-pair", () =>
						this.triggerContextDestructiveAction(),
					),
				);
			}
		} else if (this.selectedEntity.kind === "workspace") {
			items.push(
				makeFooterButton(primaryKeyText("app.remote.revoke"), "Unregister", () =>
					this.triggerContextDestructiveAction(),
				),
			);
		}
		items.push(makeFooterButton(primaryKeyText("app.remote.refresh"), "Refresh", () => void this.refresh()));
		items.push(
			makeFooterButton(
				primaryKeyText("tui.select.cancel"),
				this.lastLayoutMode !== "wide" && this.focusedPane === "detail" ? "Back" : "Close",
				() => this.handleCancel(),
			),
		);
		return tiny ? buildInlineRow(items, width) : sliceRenderFrame(wrapInlineRows(items, width), 0, 2);
	}
}
