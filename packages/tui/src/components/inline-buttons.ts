import type { Component, MouseEvent } from "../tui.ts";

/** One row of terminal cells, in the same local coordinates as a component's mouse events. */
interface InlineButton {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly onPress: () => void;
	/** For controls such as list rows that show their own highlight instead of the default underline. */
	readonly onHover?: () => void;
}

// The renderer can hit-test the installed handler without replaying moves on every paint. Replaying a move
// would override keyboard navigation in a list under a stationary pointer.
const byHandler = new WeakMap<NonNullable<Component["handleMouse"]>, InlineButtons>();

export function buttonAt(component: Component, x: number, y: number): InlineButton | undefined {
	return component.handleMouse && byHandler.get(component.handleMouse)?.at(x, y);
}

/** Bind `handleMouse` to the component, then clear and place its buttons as each frame is drawn. */
export class InlineButtons {
	private readonly buttons: InlineButton[] = [];

	constructor() {
		byHandler.set(this.handleMouse, this);
	}

	clear(): void {
		this.buttons.length = 0;
	}

	add(button: InlineButton): void {
		this.buttons.push(button);
	}

	at(x: number, y: number): InlineButton | undefined {
		return this.buttons.find((button) => button.y === y && x >= button.x && x < button.x + button.width);
	}

	readonly handleMouse = (event: MouseEvent): boolean => {
		const button = this.at(event.x, event.y);
		if (!button) return false;
		if (event.kind === "down" && event.button === "left") button.onPress();
		else if (event.kind === "move" && event.button === "none" && button.onHover) button.onHover();
		else return false;
		return true;
	};
}
