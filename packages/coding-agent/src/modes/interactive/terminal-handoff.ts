import { prepareTuiHandoff, type TUI } from "@hansjm10/volt-tui";

type Renderer = Pick<TUI, "terminal" | "mode" | "stop" | "start" | "requestRender">;

type Ownership =
	| "active"
	| "shuttingDown"
	| "stopped"
	| { phase: "draining" | "handedOff"; controller: AbortController };

export interface TerminalHandoff {
	readonly signal: AbortSignal;
	/** Only the current owner can resume, and only once. */
	resume(): void;
}

/** One owner across renderer changes, from the shortcut through the eventual return of stdin. */
export class TerminalLifecycle {
	private owner: Ownership = "active";
	private readonly renderer: () => Renderer;

	constructor(renderer: () => Renderer) {
		this.renderer = renderer;
	}

	get active(): boolean {
		return this.owner === "active";
	}

	get closing(): boolean {
		return this.owner === "shuttingDown" || this.owner === "stopped";
	}

	beginShutdown(): boolean {
		if (this.closing) return false;
		const previous = this.owner;
		this.owner = "shuttingDown";
		if (typeof previous === "object") previous.controller.abort();
		return true;
	}

	stop(): void {
		this.beginShutdown();
		this.owner = "stopped";
	}

	private resume(ui: Renderer, owner: Ownership): void {
		if (this.owner !== owner) return;
		ui.start();
		ui.requestRender(true);
		if (this.owner === owner) this.owner = "active";
	}

	async acquire(): Promise<TerminalHandoff | undefined> {
		if (!this.active) return undefined;
		const ui = this.renderer();
		const controller = new AbortController();
		const claim = { phase: "draining", controller } as const;
		this.owner = claim;
		try {
			// Revoke input in this turn, even for the remainder of the shortcut's chunk.
			await prepareTuiHandoff(ui.terminal);
		} catch (error) {
			// The session revoked input and the adapter may already have detached.
			// Restore both through the same stop/start cycle as a completed handoff.
			if (this.owner === claim) {
				ui.stop({ preserveScreen: true });
				this.resume(ui, claim);
			}
			throw error;
		}
		if (this.owner !== claim) return undefined;
		try {
			ui.stop({ preserveScreen: ui.mode === "fullscreen" });
		} catch (error) {
			if (this.owner === claim) this.owner = "active";
			throw error;
		}
		if (this.owner !== claim) return undefined;
		const handoff = { phase: "handedOff", controller } as const;
		this.owner = handoff;
		return {
			signal: controller.signal,
			resume: () => this.resume(ui, handoff),
		};
	}
}
