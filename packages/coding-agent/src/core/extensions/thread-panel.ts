import type { ExtensionAPI, ExtensionContext, ExtensionPanel } from "./types.ts";

export interface PanelUpdate {
	key: string;
	panel?: ExtensionPanel;
	name?: { value: string; replace: string[] };
}

export interface PromptPanel {
	userText(): AsyncIterable<string>;
	show(update: PanelUpdate): Promise<void>;
}

export type PanelRequest = { kind: "history"; token: number } | { kind: "show"; token: number; update: PanelUpdate };

export interface TextPage {
	text: string[];
	more: boolean;
	partial: boolean;
}

/** The only history projection exposed to a panel. Split exceptional single messages across frames too. */
function* pages(ctx: ExtensionContext): Generator<TextPage> {
	const entries = ctx.sessionManager.getEntries();
	const limit = 128 * 1024;
	let text: string[] = [];
	let size = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content } = entry.message;
		const value =
			typeof content === "string"
				? content
				: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (!value) continue;
		if (text.length >= 64 || size + value.length > limit) {
			if (text.length) yield { text, more: true, partial: false };
			text = [];
			size = 0;
		}
		let offset = 0;
		while (value.length - offset > limit) {
			yield { text: [value.slice(offset, offset + limit)], more: true, partial: true };
			offset += limit;
		}
		text.push(value.slice(offset));
		size += value.length - offset;
	}
	yield { text, more: false, partial: false };
}

/** Only the last matching event may finish a panel update after its handler returns. */
export class PanelHost {
	private next = 0;
	private readonly pending = new Map<number, { ctx: ExtensionContext; history?: Generator<TextPage> }>();
	private latest?: { token: number; ui: ExtensionContext["ui"]; signal?: AbortSignal };
	private writes = Promise.resolve();

	begin(ctx: ExtensionContext, start: boolean) {
		const token = ++this.next;
		if (start) this.latest = undefined;
		this.pending.set(token, { ctx, ...(start && { history: pages(ctx) }) });
		return token;
	}

	end(token: number) {
		this.pending.delete(token);
	}

	async receive(request: PanelRequest, api: ExtensionAPI, active: () => void) {
		const { token } = request;
		const event = this.pending.get(token);
		if (request.kind === "history") {
			if (!event?.history) throw new Error("No live session history");
			return event.history.next().value;
		}
		if (event && token > (this.latest?.token ?? 0))
			this.latest = { token, ui: event.ctx.ui, signal: event.ctx.signal };
		const { key, panel, name } = request.update;
		const write = async () => {
			active();
			if (this.latest?.token !== token || this.latest.signal?.aborted) return;
			this.latest.ui.setPanel(key, panel);
			if (!name) return;
			const current = api.getSessionName()?.trim();
			if (!current || name.replace.includes(current)) await api.setSessionName(name.value);
		};
		const result = this.writes.then(write);
		this.writes = result.catch(() => {});
		await result;
	}
}
