import { basename } from "node:path";
import type { LiveValue, RpcPromptCacheStatus } from "@hansjm10/volt-protocol";
import type { Terminal } from "@hansjm10/volt-tui";
import type { GoalEnd } from "../../core/run-outcome.ts";
import type { TurnDoneAlert } from "../../core/settings-manager.ts";
import { playFinishedSound } from "./finished-sound.ts";

const TURN_DONE_ALERT_BUSY_RETRY_MS = 250;

/** Read the TUI's current conversation and terminal, including when a timer fires. */
interface AlertHost {
	mode(): TurnDoneAlert;
	shuttingDown(): boolean;
	phase(): Pick<Extract<LiveValue, { kind: "phase" }>, "run" | "compaction" | "retry"> | undefined;
	promptCache(): RpcPromptCacheStatus | null;
	planReady(): boolean;
	cwd(): string | undefined;
	terminal(): Pick<Terminal, "focusState" | "alert" | "notify">;
}

/** Turn completion waits for idle; the independent cache warning only applies at its deadline. */
export class AlertController {
	private readonly host: AlertHost;
	private turnTimer: ReturnType<typeof setTimeout> | undefined;
	private cacheAlert: { until: number; timer: ReturnType<typeof setTimeout> } | undefined;

	constructor(host: AlertHost) {
		this.host = host;
	}

	/** Even a silent turn (interrupted or part of an ongoing goal) supersedes the previous one. */
	turnDone(silent: boolean, goal?: GoalEnd): void {
		this.clearTurn();
		if (silent || goal === "stopped" || this.host.mode() === "off" || this.host.shuttingDown()) return;

		const attempt = () => {
			this.turnTimer = undefined;
			const mode = this.host.mode();
			if (mode === "off" || this.host.shuttingDown()) return;
			const phase = this.host.phase();
			if (phase?.run !== undefined || phase?.compaction !== undefined || phase?.retry !== undefined) {
				this.turnTimer = setTimeout(attempt, TURN_DONE_ALERT_BUSY_RETRY_MS);
				return;
			}
			this.deliver(mode, () => {
				if (goal !== undefined) return `Goal ${goal}`;
				return this.host.planReady() ? "Plan ready for approval" : "Finished responding";
			});
		};
		this.turnTimer = setTimeout(attempt, 0);
	}

	/** Follow the end of idle keepalive, not the expiry that each cache refresh moves. */
	syncPromptCache(): void {
		const status = this.host.promptCache();
		const until = status?.kind === "retained" ? status.keepAliveUntil : undefined;
		if (until === this.cacheAlert?.until) return;
		this.clearPromptCache();
		const alert = this.host.mode();
		if (until === undefined || alert === "off" || alert === "sound") return;

		const timer = setTimeout(
			() => {
				this.cacheAlert = undefined;
				const mode = this.host.mode();
				if (
					mode === "off" ||
					mode === "sound" ||
					this.host.shuttingDown() ||
					this.host.phase()?.run !== undefined
				) {
					return;
				}
				const current = this.host.promptCache();
				if (current?.kind !== "retained" || current.expiresAt === undefined) return;
				const remaining = current.expiresAt - Date.now();
				if (remaining <= 0) return;
				this.deliver(mode, () => `Prompt cache expires in ${Math.ceil(remaining / 60_000)}m`);
			},
			Math.max(0, until - Date.now()),
		);
		timer.unref?.();
		this.cacheAlert = { until, timer };
	}

	clearPromptCache(): void {
		clearTimeout(this.cacheAlert?.timer);
		this.cacheAlert = undefined;
	}

	reset(): void {
		this.clearTurn();
		this.clearPromptCache();
	}

	private clearTurn(): void {
		clearTimeout(this.turnTimer);
		this.turnTimer = undefined;
	}

	private deliver(mode: Exclude<TurnDoneAlert, "off">, message: () => string): void {
		const terminal = this.host.terminal();
		// Terminals without focus reporting stay "unknown" and should still alert.
		if (terminal.focusState === "focused") return;
		if (mode === "sound") {
			playFinishedSound(() => {
				if (this.host.shuttingDown()) return;
				const current = this.host.terminal();
				if (current.focusState !== "focused") current.alert();
			});
		} else if (mode === "notify") {
			terminal.notify("Volt", `${message()} · ${basename(this.host.cwd() ?? "")}`);
		} else {
			terminal.alert();
		}
	}
}
