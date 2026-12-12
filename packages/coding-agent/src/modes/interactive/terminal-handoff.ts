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

	async acquire(): Promise<TerminalHandoff | undefined> {
		if (!this.active) return undefined;
		const ui = this.renderer();
		const controller = new AbortController();
		const claim = { phase: "draining", controller } as const;
		this.owner = claim;
		try {
			// Revoke input in this turn, even for the remainder of the shortcut's chunk.
			await prepareTuiHandoff(ui.terminal);
			if (this.owner !== claim) return undefined;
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
			resume: () => {
				if (this.owner !== handoff) return;
				this.owner = "active";
				ui.start();
				ui.requestRender(true);
			},
		};
	}
}
