import {
	buildInlineRow,
	type Component,
	createRenderFrame,
	getKeybindings,
	type MouseWheelEvent,
	onAnimationTick,
	type RenderFrame,
	type SelectItem,
	SelectList,
	truncateToWidth,
} from "@hansjm10/volt-tui";
import {
	IROH_REMOTE_ACCESS_PRESET_NAMES,
	type IrohRemoteAccessPresetName,
	isIrohRemoteAccessPresetName,
} from "../../../core/remote/iroh/access-grant.ts";
import { getSelectListTheme, theme } from "../../../core/theme/runtime.ts";
import type { ControlEvent, ControlKeepAwakeStatus } from "../../../daemon/control-protocol.ts";
import {
	ConfirmDialogController,
	currentSpinnerFrame,
	makeFooterButton,
	type NoticeTone,
	PickerModalController,
	sanitizeTerminalText,
	wrapBorderedFrame,
} from "./dialog-chrome.ts";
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
import { MasterDetailScreenController, OfflineScreenController } from "./remote-control-screens.ts";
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
	deriveRemoteCapabilities,
	displayClientLabel,
	displayWorkspaceName,
} from "./remote-control-views.ts";

export {
	createRemoteControlBackend,
	type RemoteControlBackend,
	RemoteControlRequestError,
	type RemoteControlSnapshot,
	type RemotePairingHandle,
};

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
	| { kind: "access-picker"; controller: PickerModalController }
	| { kind: "workspace-picker"; access: IrohRemoteAccessPresetName; controller: PickerModalController }
	| { kind: "confirm-credential-reset"; dirty: boolean; controller: ConfirmDialogController }
	| {
			kind: "confirm-recover";
			workspaceName: string;
			access: IrohRemoteAccessPresetName;
			backupPath: string;
			originMessage: string;
			controller: ConfirmDialogController;
	  }
	| {
			kind: "confirm-revoke" | "confirm-repair" | "confirm-full-access" | "confirm-unregister";
			controller: ConfirmDialogController;
	  }
	| PairingModalState;

type ScreenState =
	| { kind: "loading"; label: string }
	| { kind: "offline"; controller: OfflineScreenController }
	| {
			kind: "confirm-regenerate";
			snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>;
			controller: ConfirmDialogController;
	  }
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
	private readonly masterDetail: MasterDetailScreenController;
	private readonly pairingView = new RemotePairingView();

	private screen: ScreenState = { kind: "loading", label: "Checking voltd…" };

	// Separated async lifetimes: full-screen transitions vs inline mutations vs pairing stream
	private screenEpoch = 0;
	private keepAwakeOp = 0;
	private keepAwakeInFlight = false;
	private keepAwakePendingNotice: string | undefined;
	private keepAwakeEventSeq = 0;
	private latestKeepAwake: ControlKeepAwakeStatus | undefined;
	private accessUpdateOp = 0;
	private accessUpdateInFlight = false;
	private accessUpdatePendingNotice: string | undefined;
	private pairingAttempt = 0;
	private pairingHandle: RemotePairingHandle | undefined;

	private unsubscribeEvents: (() => void) | undefined;
	private unsubscribeAnimation: (() => void) | undefined;
	private relativeTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(backend: RemoteControlBackend, options: RemoteControlCenterOptions) {
		this.backend = backend;
		this.options = options;
		this.masterDetail = new MasterDetailScreenController({
			getCurrentWorkspaceName: () => this.options.getCurrentWorkspaceName(),
			getCurrentWorkspacePath: () => this.options.getCurrentWorkspacePath(),
			getCurrentSessionId: () => this.options.getCurrentSessionId(),
			requestRender: () => this.options.requestRender(),
			onStateChange: () => this.syncTimers(),
			onRefresh: () => void this.refresh(),
			onOpenPairing: () => {
				this.openAccessPicker();
				this.options.requestRender();
			},
			onToggleKeepAwake: () => void this.toggleKeepAwake(),
			onCheckRelay: () => void this.checkRelayAccess(),
			onRegisterCurrent: () => void this.registerCurrentWorkspace(),
			onOpenCredentialReset: () => this.openCredentialResetConfirm(),
			onApplyPreset: (clientNodeId, preset) => void this.applyClientAccessPreset(clientNodeId, preset),
			onOpenFullAccessConfirm: (clientNodeId) => this.openFullAccessConfirm(clientNodeId),
			onOpenRevoke: (clientNodeId) => this.openRevokeConfirm(clientNodeId),
			onOpenRepair: (clientNodeId) => this.openRepairConfirm(clientNodeId),
			onOpenUnregister: (workspaceName) => this.openUnregisterConfirm(workspaceName),
			onClose: () => this.options.onClose(),
		});
	}

	async start(): Promise<void> {
		if (this.disposed) return;
		this.unsubscribeEvents ??= this.backend.subscribeEvents((event) => this.onDaemonEvent(event));
		await this.refresh();
	}

	invalidate(): void {
		this.pairingView.clearPairingQrImage();
		if (this.screen.kind === "confirm-regenerate") {
			this.screen.controller.invalidate();
		} else if (this.screen.kind === "online" && this.screen.modal && this.screen.modal.kind !== "pairing") {
			this.screen.modal.controller.invalidate();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.beginScreenEpoch();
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

	private beginScreenEpoch(): number {
		this.screenEpoch += 1;
		this.keepAwakeOp += 1;
		this.keepAwakeInFlight = false;
		this.keepAwakePendingNotice = undefined;
		this.accessUpdateOp += 1;
		this.accessUpdateInFlight = false;
		this.accessUpdatePendingNotice = undefined;
		return this.screenEpoch;
	}

	private disposePairing(): void {
		this.pairingAttempt += 1;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.pairingView.clearPairingQrImage(true);
	}

	private currentPendingNotice(): string | undefined {
		return this.accessUpdatePendingNotice ?? this.keepAwakePendingNotice;
	}

	private syncTimers(): void {
		if (this.disposed) return;
		const visibleInlinePending =
			this.screen.kind === "online" && this.screen.modal === undefined && this.currentPendingNotice() !== undefined;
		const animating =
			this.screen.kind === "loading" ||
			visibleInlinePending ||
			(this.screen.kind === "online" &&
				this.screen.modal?.kind === "pairing" &&
				(this.screen.modal.phase === "starting" ||
					this.screen.modal.phase === "ticket" ||
					this.screen.modal.phase === "waiting"));

		if (animating) {
			this.unsubscribeAnimation ??= onAnimationTick(() => {
				if (!this.disposed) this.options.requestRender();
			});
		} else {
			this.stopAnimation();
		}

		const needsClock =
			!animating &&
			this.screen.kind === "online" &&
			this.screen.modal === undefined &&
			this.masterDetail.needsRelativeClock();

		if (needsClock) {
			if (!this.relativeTimer) {
				this.relativeTimer = setInterval(() => {
					if (!this.disposed && this.screen.kind === "online") this.options.requestRender();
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
		if (event.type === "keep_awake_changed") {
			this.keepAwakeEventSeq += 1;
			this.latestKeepAwake = event.keepAwake;
			if (this.screen.kind === "online") {
				this.screen = {
					...this.screen,
					status: { ...this.screen.status, keepAwake: event.keepAwake },
				};
				this.options.requestRender();
			}
			return;
		}
		if (event.type === "daemon_shutdown") {
			this.keepAwakeEventSeq += 1;
			this.latestKeepAwake = undefined;
			this.beginScreenEpoch();
			this.disposePairing();
			this.screen = {
				kind: "offline",
				controller: this.createOfflineController({
					kind: "offline",
					state: "not-running",
					error: "voltd shut down",
				}),
			};
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private createOfflineController(
		snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
		preferredKey?: string,
	): OfflineScreenController {
		return new OfflineScreenController(
			snapshot,
			{
				onStart: () => void this.startDaemon(),
				onOpenRegenerate: () => this.openRegenerateConfirm(),
				onRefresh: () => void this.refresh(),
				onClose: () => this.options.onClose(),
				requestRender: () => this.options.requestRender(),
			},
			preferredKey,
		);
	}

	// ============================================================================
	// Input & Wheel Routing (delegated cleanly to active screen controller)
	// ============================================================================

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.disposed) return false;
		if (this.screen.kind === "loading") return true;
		if (this.screen.kind === "offline") return this.screen.controller.handleWheel(event);
		if (this.screen.kind === "confirm-regenerate") return this.screen.controller.handleWheel(event);

		if (this.screen.modal !== undefined) {
			if (this.screen.modal.kind === "pairing") {
				this.pairingView.scroll(event.direction * 3);
				this.options.requestRender();
				return true;
			}
			return this.screen.modal.controller.handleWheel(event);
		}
		return this.masterDetail.handleWheel(event, this.screen.status);
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const kb = getKeybindings();

		if (kb.matches(data, "tui.select.cancel")) {
			this.handleCancel();
			return;
		}

		if (this.screen.kind === "loading") return;
		if (this.screen.kind === "offline") {
			this.screen.controller.handleInput(data);
			return;
		}
		if (this.screen.kind === "confirm-regenerate") {
			this.screen.controller.handleInput(data);
			return;
		}

		if (this.screen.modal !== undefined) {
			this.handleOnlineModalInput(data, this.screen.modal);
			return;
		}

		this.masterDetail.handleInput(data, this.screen.status);
	}

	private handleOnlineModalInput(data: string, modal: OnlineModal): void {
		if (modal.kind !== "pairing") {
			modal.controller.handleInput(data);
			return;
		}

		const kb = getKeybindings();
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

	private handleCancel(): void {
		if (this.screen.kind === "confirm-regenerate") {
			this.screen = {
				kind: "offline",
				controller: this.createOfflineController(this.screen.snapshot, "regenerate-state"),
			};
			this.syncTimers();
			this.options.requestRender();
			return;
		}

		if (this.screen.kind === "online" && this.screen.modal !== undefined) {
			const modal = this.screen.modal;
			if (modal.kind === "confirm-credential-reset" && modal.dirty) {
				void this.refresh();
				return;
			}
			if (modal.kind === "confirm-recover") {
				this.screen = {
					...this.screen,
					modal: {
						kind: "pairing",
						workspaceName: modal.workspaceName,
						access: modal.access,
						phase: "failed",
						message: modal.originMessage,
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
			this.screen = {
				kind: "online",
				status: this.screen.status,
				...(this.screen.notice === undefined ? {} : { notice: this.screen.notice }),
				...(this.screen.noticeTone === undefined ? {} : { noticeTone: this.screen.noticeTone }),
			};
			this.syncTimers();
			this.options.requestRender();
			return;
		}

		if (this.screen.kind === "online" && this.masterDetail.handleBackOrClose()) {
			return;
		}
		this.options.onClose();
	}

	// ============================================================================
	// Modal Builders
	// ============================================================================

	private openRegenerateConfirm(): void {
		if (this.screen.kind !== "offline") return;
		const snapshot = this.screen.controller.getSnapshot();
		const spec = buildConfirmRegenerateSpec(snapshot, () => void this.regenerateState());
		this.screen = {
			kind: "confirm-regenerate",
			snapshot,
			controller: new ConfirmDialogController(
				spec,
				() => this.handleCancel(),
				() => this.options.requestRender(),
			),
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openRevokeConfirm(clientNodeId: string): void {
		if (this.screen.kind !== "online") return;
		const spec = buildConfirmRevokeSpec(this.screen.status, clientNodeId, () => void this.revokeClient(clientNodeId));
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-revoke",
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openRepairConfirm(clientNodeId: string): void {
		if (this.screen.kind !== "online") return;
		const spec = buildConfirmRepairSpec(
			this.screen.status,
			clientNodeId,
			() => void this.approveClientRepair(clientNodeId),
		);
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-repair",
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openFullAccessConfirm(clientNodeId: string): void {
		if (this.screen.kind !== "online" || this.accessUpdateInFlight) return;
		const spec = buildConfirmFullAccessSpec(
			this.screen.status,
			clientNodeId,
			() => void this.applyClientAccessPreset(clientNodeId, "full"),
		);
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-full-access",
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openUnregisterConfirm(workspaceName: string): void {
		if (this.screen.kind !== "online") return;
		const spec = buildConfirmUnregisterSpec(
			this.screen.status,
			workspaceName,
			() => void this.unregisterWorkspace(workspaceName),
		);
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-unregister",
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openCredentialResetConfirm(error?: string): void {
		if (this.screen.kind !== "online") return;
		const spec = buildConfirmCredentialResetSpec(this.screen.status, error, () => void this.resetRelayCredential());
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-credential-reset",
				dirty: error !== undefined,
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openRecoverConfirm(
		workspaceName: string,
		access: IrohRemoteAccessPresetName,
		backupPath: string,
		originMessage: string,
	): void {
		if (this.screen.kind !== "online") return;
		const spec = buildConfirmRecoverSpec(backupPath, () => void this.recoverStateBackup(backupPath));
		this.screen = {
			...this.screen,
			modal: {
				kind: "confirm-recover",
				workspaceName,
				access,
				backupPath,
				originMessage,
				controller: new ConfirmDialogController(
					spec,
					() => this.handleCancel(),
					() => this.options.requestRender(),
				),
			},
		};
		this.syncTimers();
		this.options.requestRender();
	}

	private openAccessPicker(notice?: string, initialAccess: IrohRemoteAccessPresetName = "coding"): void {
		if (this.screen.kind !== "online") return;
		const capabilities = deriveRemoteCapabilities(
			this.screen.status,
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
		);
		if (!capabilities.canPair) return;

		const items: SelectItem[] = IROH_REMOTE_ACCESS_PRESET_NAMES.map((name) => ({
			value: name,
			label: ACCESS_PRESET_DETAILS[name].label,
			description: ACCESS_PRESET_DETAILS[name].description,
		}));
		const list = new SelectList(items, items.length, getSelectListTheme(), {
			minPrimaryColumnWidth: 13,
			maxPrimaryColumnWidth: 15,
			requestRender: () => this.options.requestRender(),
		});
		const initialIdx = Math.max(0, IROH_REMOTE_ACCESS_PRESET_NAMES.indexOf(initialAccess));
		list.setSelectedIndex(initialIdx);
		list.onCancel = () => this.handleCancel();
		list.onSelect = (item) => {
			if (!isIrohRemoteAccessPresetName(item.value) || this.screen.kind !== "online") return;
			const liveCaps = deriveRemoteCapabilities(
				this.screen.status,
				this.options.getCurrentWorkspaceName(),
				this.options.getCurrentWorkspacePath(),
			);
			if (!liveCaps.canPair) {
				this.screen = {
					kind: "online",
					status: this.screen.status,
					notice: liveCaps.pairingDisabledReason ?? "Pairing is currently unavailable.",
					noticeTone: "warning",
				};
				this.masterDetail.revealTopNotice();
				this.syncTimers();
				this.options.requestRender();
				return;
			}
			if (liveCaps.sharedWorkspaces.length === 1) {
				void this.beginPairing(liveCaps.sharedWorkspaces[0]!.name, item.value);
			} else {
				this.openWorkspacePicker(item.value);
				this.options.requestRender();
			}
		};

		const multiStep = capabilities.sharedWorkspaces.length > 1;
		const controller = new PickerModalController({
			selectList: list,
			itemCount: items.length,
			title: "Pair a Phone · Access",
			rightLabel: multiStep ? "Step 1 of 2" : "Access",
			cancelLabel: "Cancel",
			introRows: [
				{ text: "PAIR A PHONE · ACCESS", tone: "accent" },
				...(notice ? [{ text: notice, tone: "success" as const, wrap: true }] : []),
				{
					text: "Choose what this phone may do before creating a one-time pairing ticket.",
					tone: "muted",
					wrap: true,
				},
			],
			captionRows: [
				{ text: "" },
				{
					text: `Full access — ${ACCESS_PRESET_DETAILS.full.description}`,
					tone: "warning",
					wrap: true,
				},
			],
			showCaptionBelowWidth: 92,
			onCancel: () => this.handleCancel(),
			requestRender: () => this.options.requestRender(),
		});

		this.screen = {
			...this.screen,
			modal: { kind: "access-picker", controller },
		};
		this.syncTimers();
	}

	private openWorkspacePicker(access: IrohRemoteAccessPresetName): void {
		if (this.screen.kind !== "online") return;
		const capabilities = deriveRemoteCapabilities(
			this.screen.status,
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
		);
		const sharedWorkspaces = capabilities.sharedWorkspaces;
		if (sharedWorkspaces.length === 0) return;

		const currentWorkspace = capabilities.currentWorkspace;
		const items: SelectItem[] = sharedWorkspaces.map((ws) => {
			const suffixes: string[] = [];
			if (ws.name === currentWorkspace?.name) suffixes.push("current");
			if (ws.toolsBlocked) suffixes.push("tools blocked");
			const safeName = displayWorkspaceName(ws.name);
			return {
				value: ws.name,
				label: suffixes.length > 0 ? `${safeName} (${suffixes.join(", ")})` : safeName,
				description: sanitizeTerminalText(ws.path),
			};
		});
		const list = new SelectList(items, items.length, getSelectListTheme(), {
			minPrimaryColumnWidth: 20,
			maxPrimaryColumnWidth: 32,
			requestRender: () => this.options.requestRender(),
		});
		const defaultIndex = currentWorkspace
			? Math.max(
					0,
					sharedWorkspaces.findIndex((ws) => ws.name === currentWorkspace.name),
				)
			: 0;
		list.setSelectedIndex(defaultIndex);
		list.onCancel = () => this.handleCancel();
		list.onSelect = (item) => {
			void this.beginPairing(item.value, access);
		};

		const controller = new PickerModalController({
			selectList: list,
			itemCount: items.length,
			title: "Pair a Phone · Workspace",
			rightLabel: "Step 2 of 2",
			cancelLabel: "Back",
			introRows: [
				{
					text: `PAIR A PHONE · ${ACCESS_PRESET_DETAILS[access].label}`,
					tone: "accent",
				},
				{ text: "Choose the phone's initial workspace.", tone: "muted", wrap: true },
			],
			captionRows: [],
			onCancel: () => this.handleCancel(),
			requestRender: () => this.options.requestRender(),
		});

		this.screen = {
			...this.screen,
			modal: { kind: "workspace-picker", access, controller },
		};
		this.syncTimers();
	}

	private pairingCallbacks(): PairingViewCallbacks {
		return {
			onCopyTicket: () => void this.copyPairingTicket(),
			onToggleQrMode: () => {
				this.togglePairingQrMode();
				this.options.requestRender();
			},
			onOpenRecover: (backupPath) => {
				if (this.screen.kind !== "online" || this.screen.modal?.kind !== "pairing") return;
				this.openRecoverConfirm(
					this.screen.modal.workspaceName,
					this.screen.modal.access,
					backupPath,
					this.screen.modal.message ?? "Iroh endpoint unavailable",
				);
			},
			onCancel: () => this.handleCancel(),
			requestRender: () => this.options.requestRender(),
		};
	}

	// ============================================================================
	// Backend Actions
	// ============================================================================

	/** Load daemon snapshot and overlay any `keep_awake_changed` event received while `load()` was in flight. */
	private async loadSnapshot(): Promise<RemoteControlSnapshot> {
		const seqBefore = this.keepAwakeEventSeq;
		const snapshot = await this.backend.load(this.options.getCurrentSessionId());
		if (snapshot.kind === "online" && this.keepAwakeEventSeq !== seqBefore && this.latestKeepAwake !== undefined) {
			return {
				kind: "online",
				status: { ...snapshot.status, keepAwake: this.latestKeepAwake },
			};
		}
		return snapshot;
	}

	private applySnapshot(
		snapshot: RemoteControlSnapshot,
		notice?: { text: string; tone?: NoticeTone },
		options: { detailKey?: string; offlineError?: string; offlineKey?: string } = {},
	): void {
		if (snapshot.kind === "online") {
			this.masterDetail.reconcile(snapshot.status, options.detailKey);
			this.masterDetail.resetWindows(notice !== undefined);
			this.screen = {
				kind: "online",
				status: snapshot.status,
				...(notice === undefined ? {} : { notice: notice.text }),
				...(notice?.tone === undefined ? {} : { noticeTone: notice.tone }),
			};
		} else {
			const nextSnapshot =
				options.offlineError === undefined ? snapshot : { ...snapshot, error: options.offlineError };
			this.screen = {
				kind: "offline",
				controller: this.createOfflineController(nextSnapshot, options.offlineKey),
			};
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async refresh(notice?: string, noticeTone?: NoticeTone): Promise<void> {
		if (this.disposed) return;
		const epoch = this.beginScreenEpoch();
		this.disposePairing();
		this.screen = { kind: "loading", label: "Refreshing remote access…" };
		this.syncTimers();
		this.options.requestRender();
		const snapshot = await this.loadSnapshot();
		if (this.disposed || epoch !== this.screenEpoch) return;
		this.applySnapshot(snapshot, notice === undefined ? undefined : { text: notice, tone: noticeTone });
	}

	private async runFullScreenMutation(options: {
		loadingLabel: string;
		action: () => Promise<{ notice?: string; noticeTone?: NoticeTone; resetEntityToStatus?: boolean }>;
		errorPrefix?: string;
		onlineFallbackNotice?: () => string | undefined;
		onErrorDetailKey?: string;
	}): Promise<void> {
		if (this.disposed) return;
		const epoch = this.beginScreenEpoch();
		this.disposePairing();
		this.screen = { kind: "loading", label: options.loadingLabel };
		this.syncTimers();
		this.options.requestRender();
		try {
			const result = await options.action();
			if (this.disposed || epoch !== this.screenEpoch) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || epoch !== this.screenEpoch) return;
			if (result.resetEntityToStatus && snapshot.kind === "online") {
				this.masterDetail.setSelectedEntityToStatus(snapshot.status);
			}
			this.applySnapshot(
				snapshot,
				result.notice === undefined ? undefined : { text: result.notice, tone: result.noticeTone },
			);
		} catch (error) {
			if (this.disposed || epoch !== this.screenEpoch) return;
			const message = error instanceof Error ? error.message : String(error);
			const snapshot = await this.loadSnapshot();
			if (this.disposed || epoch !== this.screenEpoch) return;
			const formattedError = options.errorPrefix ? `${options.errorPrefix}: ${message}` : message;
			const fallbackNotice = options.onlineFallbackNotice?.();
			if (snapshot.kind === "online") {
				const notice = fallbackNotice
					? { text: fallbackNotice, tone: "success" as NoticeTone }
					: { text: formattedError, tone: "error" as NoticeTone };
				this.applySnapshot(snapshot, notice, { detailKey: options.onErrorDetailKey });
			} else {
				this.applySnapshot(snapshot, undefined, { offlineError: formattedError });
			}
		}
	}

	private startDaemon(): Promise<void> {
		return this.runFullScreenMutation({
			loadingLabel: "Starting voltd…",
			action: async () => {
				await this.backend.startDaemon();
				return { notice: "Daemon started" };
			},
		});
	}

	private regenerateState(): Promise<void> {
		let regenerated = false;
		return this.runFullScreenMutation({
			loadingLabel: "Backing up and regenerating daemon state…",
			action: async () => {
				const result = await this.backend.regenerateState();
				regenerated = true;
				await this.backend.startDaemon();
				return {
					notice: `Daemon state regenerated; backup saved to ${result.backupPath} · new Iroh identity created`,
				};
			},
			onlineFallbackNotice: () => (regenerated ? "Daemon state was regenerated" : undefined),
			errorPrefix: "State regeneration failed",
		});
	}

	private recoverStateBackup(backupPath: string): Promise<void> {
		return this.runFullScreenMutation({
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
		return this.runFullScreenMutation({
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
		return this.runFullScreenMutation({
			loadingLabel: `Unregistering workspace ${name}…`,
			action: async () => {
				await this.backend.unregisterWorkspace(name);
				return { notice: `Unregistered workspace ${name}.`, resetEntityToStatus: true };
			},
			errorPrefix: "Unregister failed",
		});
	}

	private revokeClient(clientNodeId: string): Promise<void> {
		return this.runFullScreenMutation({
			loadingLabel: "Revoking device…",
			action: async () => {
				await this.backend.revokeClient(clientNodeId);
				return { notice: `Revoked ${abbreviatedId(clientNodeId, 20)}`, resetEntityToStatus: true };
			},
			errorPrefix: "Revoke failed",
		});
	}

	private approveClientRepair(clientNodeId: string): Promise<void> {
		return this.runFullScreenMutation({
			loadingLabel: "Allowing device to re-pair…",
			action: async () => {
				await this.backend.approveClientRepair(clientNodeId);
				return { notice: "Re-pair approved. Choose Pair a phone and scan a fresh QR." };
			},
			errorPrefix: "Repair approval failed",
		});
	}

	private async toggleKeepAwake(): Promise<void> {
		if (this.disposed || this.screen.kind !== "online" || this.keepAwakeInFlight) return;
		const nextEnabled = !this.screen.status.keepAwake.enabled;
		const op = ++this.keepAwakeOp;
		const seqBefore = this.keepAwakeEventSeq;
		this.keepAwakeInFlight = true;
		this.keepAwakePendingNotice = nextEnabled ? "Enabling keep-awake…" : "Disabling keep-awake…";
		this.masterDetail.revealTopNotice();
		this.syncTimers();
		this.options.requestRender();
		try {
			const rpcResult: ControlKeepAwakeStatus = await this.backend.setKeepAwake(nextEnabled);
			if (this.disposed || op !== this.keepAwakeOp) return;
			const keepAwake =
				this.keepAwakeEventSeq > seqBefore && this.latestKeepAwake !== undefined ? this.latestKeepAwake : rpcResult;
			this.keepAwakeInFlight = false;
			this.keepAwakePendingNotice = undefined;
			if (this.screen.kind === "online") {
				this.screen = {
					...this.screen,
					status: { ...this.screen.status, keepAwake },
					notice:
						keepAwake.state === "active"
							? `Keep-awake enabled${keepAwake.method ? ` (${keepAwake.method})` : ""}.`
							: keepAwake.state === "degraded"
								? `Keep-awake degraded${keepAwake.reason ? `: ${keepAwake.reason}` : "."}`
								: "Keep-awake disabled.",
					noticeTone: keepAwake.state === "degraded" ? "warning" : "success",
				};
				this.masterDetail.revealTopNotice();
			}
		} catch (error) {
			if (this.disposed || op !== this.keepAwakeOp) return;
			const message = `Keep-awake update failed: ${error instanceof Error ? error.message : String(error)}`;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || op !== this.keepAwakeOp) return;
			this.keepAwakeInFlight = false;
			this.keepAwakePendingNotice = undefined;
			if (snapshot.kind === "offline") {
				this.beginScreenEpoch();
				this.disposePairing();
				this.applySnapshot(snapshot, undefined, { offlineError: message });
				return;
			}
			if (this.screen.kind === "online") {
				this.masterDetail.reconcile(snapshot.status);
				this.masterDetail.revealTopNotice();
				this.screen = {
					...this.screen,
					status: snapshot.status,
					notice: message,
					noticeTone: "error",
				};
			}
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async applyClientAccessPreset(clientNodeId: string, preset: IrohRemoteAccessPresetName): Promise<void> {
		if (this.disposed || this.screen.kind !== "online" || this.accessUpdateInFlight) return;
		const client = this.screen.status.clients.find((candidate) => candidate.clientNodeId === clientNodeId);
		if (!client) return;

		const op = ++this.accessUpdateOp;
		this.accessUpdateInFlight = true;
		const label = ACCESS_PRESET_DETAILS[preset].label;
		this.accessUpdatePendingNotice = `Applying ${label} preset…`;
		// Close confirm-full-access if that dialog triggered this update; leave unrelated modals untouched.
		this.screen = {
			...this.screen,
			modal: this.screen.modal?.kind === "confirm-full-access" ? undefined : this.screen.modal,
		};
		this.masterDetail.revealTopNotice();
		this.syncTimers();
		this.options.requestRender();
		try {
			const updated = await this.backend.updateClientAccess(clientNodeId, client.rpcGrant.revision, preset);
			if (this.disposed || op !== this.accessUpdateOp) return;
			this.accessUpdateInFlight = false;
			this.accessUpdatePendingNotice = undefined;
			if (this.screen.kind === "online") {
				this.screen = {
					...this.screen,
					status: {
						...this.screen.status,
						clients: this.screen.status.clients.map((entry) =>
							entry.clientNodeId === clientNodeId ? updated : entry,
						),
					},
					notice: `Updated ${displayClientLabel(updated.label)} to ${label} (rev ${updated.rpcGrant.revision}).`,
					noticeTone: "success",
				};
				if (this.masterDetail.isViewingDevice(clientNodeId)) {
					this.masterDetail.setDetailSelectedKey(`preset:${preset}`);
				}
				this.masterDetail.revealTopNotice();
			}
		} catch (error) {
			if (this.disposed || op !== this.accessUpdateOp) return;
			this.accessUpdatePendingNotice = "Refreshing device permissions…";
			this.options.requestRender();
			const isConflict = error instanceof RemoteControlRequestError && error.code === "revision_conflict";
			const snapshot = await this.loadSnapshot();
			if (this.disposed || op !== this.accessUpdateOp) return;
			this.accessUpdateInFlight = false;
			this.accessUpdatePendingNotice = undefined;
			if (snapshot.kind === "offline") {
				this.beginScreenEpoch();
				this.disposePairing();
				this.applySnapshot(snapshot);
				return;
			}
			const refreshed = snapshot.status.clients.find((c) => c.clientNodeId === clientNodeId);
			const noticeText = isConflict
				? `Device permissions changed elsewhere; refreshed${refreshed ? ` to rev ${refreshed.rpcGrant.revision}` : ""}. Apply again if needed.`
				: `Access update failed: ${error instanceof Error ? error.message : String(error)}`;
			const noticeTone: NoticeTone = isConflict ? "warning" : "error";
			if (this.screen.kind === "online") {
				this.masterDetail.reconcile(snapshot.status);
				this.masterDetail.revealTopNotice();
				// Preserve any unrelated modal the user opened while the background preset request was in flight.
				this.screen = {
					...this.screen,
					status: snapshot.status,
					notice: noticeText,
					noticeTone,
				};
			} else {
				this.applySnapshot(snapshot, { text: noticeText, tone: noticeTone });
				return;
			}
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async beginPairing(workspaceName: string, access: IrohRemoteAccessPresetName): Promise<void> {
		if (this.disposed || this.screen.kind !== "online") return;
		this.beginScreenEpoch();
		this.disposePairing();
		const pairingAttempt = this.pairingAttempt;
		this.pairingView.reset("pairing-back");
		this.screen = {
			...this.screen,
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
				this.screen.kind !== "online" ||
				this.screen.modal?.kind !== "pairing" ||
				this.screen.modal.workspaceName !== workspaceName ||
				this.screen.modal.access !== access
			) {
				handle.dispose();
				return;
			}
			if (this.screen.modal.phase === "completed" || this.screen.modal.phase === "failed") {
				handle.dispose();
			} else {
				this.pairingHandle = handle;
			}
		} catch (error) {
			const recoveryBackup =
				error instanceof RemoteControlRequestError && error.code === "iroh_unavailable"
					? await this.backend.findRecoveryBackup().catch(() => undefined)
					: undefined;
			if (
				this.disposed ||
				pairingAttempt !== this.pairingAttempt ||
				this.screen.kind !== "online" ||
				this.screen.modal?.kind !== "pairing"
			) {
				return;
			}
			this.screen = {
				...this.screen,
				modal: {
					...this.screen.modal,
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
			this.screen.kind !== "online" ||
			this.screen.modal?.kind !== "pairing"
		) {
			return;
		}
		const modal = this.screen.modal;
		if (event.phase === "ticket" && event.ticket) {
			this.screen = {
				...this.screen,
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
			this.screen = { ...this.screen, modal: { ...modal, phase: "waiting" } };
		} else if (event.phase === "completed") {
			this.pairingView.clearPairingQrImage(true);
			this.screen = {
				...this.screen,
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
			this.screen = {
				...this.screen,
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
			this.disposed ||
			this.screen.kind !== "online" ||
			this.screen.modal?.kind !== "pairing" ||
			!isPairingTicketActive(this.screen.modal)
		) {
			return;
		}
		const pairingAttempt = this.pairingAttempt;
		const ticket = this.screen.modal.ticket;
		try {
			await this.options.copyText(ticket);
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.screen.kind === "online" &&
				this.screen.modal?.kind === "pairing" &&
				isPairingTicketActive(this.screen.modal) &&
				this.screen.modal.ticket === ticket
			) {
				this.screen = {
					...this.screen,
					modal: { ...this.screen.modal, message: "Pairing ticket copied", messageTone: "success" },
				};
			}
		} catch (error) {
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.screen.kind === "online" &&
				this.screen.modal?.kind === "pairing" &&
				isPairingTicketActive(this.screen.modal) &&
				this.screen.modal.ticket === ticket
			) {
				this.screen = {
					...this.screen,
					modal: {
						...this.screen.modal,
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
			this.screen.kind !== "online" ||
			this.screen.modal?.kind !== "pairing" ||
			!isPairingTicketActive(this.screen.modal)
		) {
			return;
		}
		const nextMode = this.screen.modal.qrMode === "auto" ? "details" : "auto";
		if (nextMode === "details") this.pairingView.clearPairingQrImage();
		this.screen = { ...this.screen, modal: { ...this.screen.modal, qrMode: nextMode } };
		this.pairingView.resetScroll();
	}

	private async resetRelayCredential(): Promise<void> {
		if (this.disposed || this.screen.kind !== "online" || this.screen.modal?.kind !== "confirm-credential-reset") {
			return;
		}
		const status = this.screen.status;
		const epoch = this.beginScreenEpoch();
		this.disposePairing();
		this.screen = { kind: "loading", label: "Resetting relay credentials…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.resetRelayCredential();
			if (this.disposed || epoch !== this.screenEpoch) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || epoch !== this.screenEpoch) return;
			if (snapshot.kind === "offline") {
				this.applySnapshot(snapshot, undefined, { offlineKey: "refresh" });
				return;
			}
			this.masterDetail.reconcile(snapshot.status);
			this.masterDetail.resetWindows(false);
			const capabilities = deriveRemoteCapabilities(
				snapshot.status,
				this.options.getCurrentWorkspaceName(),
				this.options.getCurrentWorkspacePath(),
			);
			if (capabilities.canPair) {
				this.screen = { kind: "online", status: snapshot.status };
				this.openAccessPicker("Relay credentials reset. Choose access for the new phone.");
				this.options.requestRender();
			} else {
				this.masterDetail.setSelectedEntityToStatus(snapshot.status);
				this.applySnapshot(
					snapshot,
					{
						text:
							snapshot.status.relayEnvironment?.move === "restart"
								? "Relay credentials reset. Restart the daemon, then pair a phone."
								: "Relay credentials reset. Register a workspace or restore phone transport, then pair a phone.",
					},
					{ detailKey: capabilities.sharedWorkspaces.length === 0 ? "register-current" : "refresh" },
				);
			}
		} catch (error) {
			if (this.disposed || epoch !== this.screenEpoch) return;
			this.screen = { kind: "online", status };
			this.openCredentialResetConfirm(`Reset failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private async checkRelayAccess(): Promise<void> {
		if (this.disposed || this.screen.kind !== "online") return;
		const epoch = this.beginScreenEpoch();
		this.disposePairing();
		this.screen = { kind: "loading", label: "Checking relay access…" };
		this.syncTimers();
		this.options.requestRender();
		let checkError: unknown;
		try {
			await this.backend.checkRelayAccess();
		} catch (error) {
			checkError = error;
		}
		if (this.disposed || epoch !== this.screenEpoch) return;
		const snapshot = await this.loadSnapshot();
		if (this.disposed || epoch !== this.screenEpoch) return;
		if (snapshot.kind === "offline") {
			this.applySnapshot(snapshot);
			return;
		}
		const capabilities = deriveRemoteCapabilities(
			snapshot.status,
			this.options.getCurrentWorkspaceName(),
			this.options.getCurrentWorkspacePath(),
		);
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
		this.masterDetail.setSelectedEntityToStatus(snapshot.status);
		this.applySnapshot(snapshot, notice, {
			detailKey: capabilities.needsRelayRecovery
				? "check-relay-access"
				: this.masterDetail.defaultDetailKeyFor(snapshot.status, { kind: "status" }),
		});
	}

	// ============================================================================
	// Rendering
	// ============================================================================

	render(width: number): RenderFrame {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.floor(this.options.getTerminalRows()));
		const tiny = safeWidth < 40 || safeHeight < 14;

		if (this.screen.kind !== "online" || this.screen.modal?.kind !== "pairing") {
			this.pairingView.clearPairingQrImage();
		}

		if (this.screen.kind === "loading") {
			return this.renderLoading(safeWidth, safeHeight, tiny, this.screen.label);
		}
		if (this.screen.kind === "offline") {
			return this.screen.controller.render(safeWidth, safeHeight, tiny);
		}
		if (this.screen.kind === "confirm-regenerate") {
			return this.screen.controller.render(safeWidth, safeHeight, tiny);
		}

		if (this.screen.modal !== undefined) {
			if (this.screen.modal.kind === "pairing") {
				return this.pairingView.render(safeWidth, safeHeight, tiny, this.screen.modal, this.pairingCallbacks());
			}
			return this.screen.modal.controller.render(safeWidth, safeHeight, tiny);
		}

		return this.masterDetail.render(safeWidth, safeHeight, tiny, this.screen.status, {
			pending: this.currentPendingNotice(),
			notice: this.screen.notice,
			noticeTone: this.screen.noticeTone,
		});
	}

	private renderLoading(width: number, height: number, tiny: boolean, label: string): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const prefix = contentWidth >= 8 ? "  " : "";
		const line = truncateToWidth(
			`${prefix}${theme.fg("accent", currentSpinnerFrame())} ${theme.fg("text", sanitizeTerminalText(label))}`,
			contentWidth,
			contentWidth > 1 ? "…" : "",
		);
		const bodyFrame = height >= 6 ? createRenderFrame(["", line]) : createRenderFrame([line]);
		const footerFrame = buildInlineRow(
			[makeFooterButton(primaryKeyText("tui.select.cancel"), "Close", () => this.options.onClose())],
			contentWidth,
		);
		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: "Remote Access",
			rightLabel: "Working…",
			rightTone: "muted",
			bodyFrame,
			footerFrame,
		});
	}
}
