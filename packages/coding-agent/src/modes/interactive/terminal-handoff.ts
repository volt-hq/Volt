import { prepareTuiHandoff, type TUI } from "@hansjm10/volt-tui";

type Renderer = Pick<TUI, "terminal" | "mode" | "stop" | "start" | "requestRender">;

type Ownership =
	| "active"
	| "shuttingDown"
	| "stopped"
	| { phase: "draining" | "handedOff" | "restarting"; controller: AbortController };

export interface TerminalHandoff {
	readonly signal: AbortSignal;
	/** Only the current owner can resume, and only once. */
	resume(): void;
}

/** One owner across renderer changes, from the shortcut through the eventual return of stdin. */
export class TerminalLifecycle {
	private owner: Ownership = "active";
	private readonly renderer: () => Renderer;
	private readonly onRestartFailure: ((error: unknown) => void) | undefined;

	constructor(renderer: () => Renderer, onRestartFailure?: (error: unknown) => void) {
		this.renderer = renderer;
		this.onRestartFailure = onRestartFailure;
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
		if (this.owner !== owner || typeof owner !== "object") return;
		// Consume the handoff before start can synchronously dispatch input.
		const restarting = { phase: "restarting", controller: owner.controller } as const;
		this.owner = restarting;
		const start = () => {
			ui.start();
			if (this.owner !== restarting) return;
			this.owner = "active";
			ui.requestRender(true);
		};
		try {
			start();
		} catch (error) {
			if (this.owner !== restarting) throw error;
			// A failed start may have rolled stdin back or left a partial listener.
			// Tear down that activation before attempting one clean attachment.
			try {
				ui.stop({ preserveScreen: true });
				if (this.owner === restarting) start();
			} catch (failure) {
				if (this.owner !== restarting || !this.onRestartFailure) throw failure;
				this.onRestartFailure(failure);
				return;
			}
			throw error;
		}
	}

	async acquire(): Promise<TerminalHandoff | undefined> {
		if (!this.active) return undefined;
		const ui = this.renderer();
		const controller = new AbortController();
		const claim = { phase: "draining", controller } as const;
		this.owner = claim;
		let drained = false;
		try {
			try {
				// Revoke input in this turn, even for the remainder of the shortcut's chunk.
				await prepareTuiHandoff(ui.terminal);
				drained = true;
			} finally {
				// Even a failed drain can detach input. Stop before restarting the session.
				if (this.owner === claim) ui.stop({ preserveScreen: !drained || ui.mode === "fullscreen" });
			}
		} catch (error) {
			// stop() itself can fail after the renderer has released the terminal.
			this.resume(ui, claim);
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
