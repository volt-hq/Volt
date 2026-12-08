/**
 * The one way a terminal client answers a host's prompt request (`select`,
 * `confirm`, `input`): the startup terminal before the TUI starts, the TUI
 * as it opens a conversation and in a live one, and an in-process CLI
 * command's project trust prompt all show it through their own dialogs and
 * answer it the same.
 */

import type { HostPromptRequest, HostResponse } from "@hansjm10/volt-protocol";

/**
 * How a prompt dialog closed: answered; cancelled by the user, or by its
 * timeout passing; or dismissed by its signal or by the client, which
 * answers nothing.
 */
export type HostPromptOutcome =
	| { readonly kind: "answered"; readonly value: string }
	| { readonly kind: "cancelled" }
	| { readonly kind: "dismissed" };

/** What ends a prompt dialog besides the user: its `signal` aborting, or `timeout` milliseconds passing. */
export interface HostPromptDialogOptions {
	readonly signal?: AbortSignal;
	readonly timeout?: number;
}

/** The dialogs a client shows a host prompt in. */
export interface HostPromptDialogs {
	/** Pick one of `options`: the answer is the label picked. */
	select(title: string, labels: readonly string[], options: HostPromptDialogOptions): Promise<HostPromptOutcome>;
	/** Enter a line of text, masked when `secret`. */
	input(
		title: string,
		placeholder: string | undefined,
		options: HostPromptDialogOptions & { readonly secret: boolean },
	): Promise<HostPromptOutcome>;
}

/**
 * A confirmation's options. The refusal comes first, so a stray Enter on a
 * question that appears unexpectedly never confirms it.
 */
export const HOST_CONFIRM_OPTIONS = ["No", "Yes"] as const;

/**
 * Show `request` in `dialogs` until the user answers or cancels it, its
 * `timeoutMs` passes, or `signal` aborts: its answer, `{ cancelled: true }`
 * once the user cancelled it or it timed out, or undefined once it was
 * dismissed or `signal` aborted (whoever asked no longer waits for it).
 */
export async function answerHostPrompt(
	dialogs: HostPromptDialogs,
	request: HostPromptRequest,
	signal?: AbortSignal,
): Promise<HostResponse | undefined> {
	if (signal?.aborted) return undefined;
	const options = {
		...(signal === undefined ? {} : { signal }),
		...(request.timeoutMs === undefined ? {} : { timeout: request.timeoutMs }),
	};
	let outcome: HostPromptOutcome;
	let answer: (value: string) => HostResponse;
	switch (request.kind) {
		case "select":
			outcome = await dialogs.select(request.title, request.options, options);
			answer = (value) => ({ value });
			break;
		case "confirm":
			outcome = await dialogs.select(`${request.title}\n${request.message}`, HOST_CONFIRM_OPTIONS, options);
			answer = (value) => ({ confirmed: value === "Yes" });
			break;
		case "input":
			outcome = await dialogs.input(request.title, request.placeholder, {
				...options,
				secret: request.secret === true,
			});
			answer = (value) => ({ value });
			break;
	}
	if (signal?.aborted || outcome.kind === "dismissed") return undefined;
	return outcome.kind === "cancelled" ? { cancelled: true } : answer(outcome.value);
}
