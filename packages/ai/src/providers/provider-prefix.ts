import { registerSessionResourceCleanup } from "../session-resources.ts";
import type { Context, Model, ProviderPrefix, StreamOptions } from "../types.ts";
import { resolvePromptCacheRetention } from "./prompt-cache.ts";

const rejected = new Map<string, Set<string>>();
registerSessionResourceCleanup((sessionId) => {
	if (sessionId === undefined) rejected.clear();
	else rejected.delete(sessionId);
});

function route(model: Model<string>) {
	return JSON.stringify([model.api, model.provider, model.baseUrl, model.id]);
}

export function rememberRejection(model: Model<string>, sessionId?: string) {
	if (!sessionId) return;
	const routes = rejected.get(sessionId) ?? new Set<string>();
	routes.add(route(model));
	rejected.set(sessionId, routes);
}

/** Called only on an SDK validation error, a failed HTTP response or the first WS error frame. */
export function unsupportedControl(status: number | undefined, payload: unknown, api: "responses" | "claude"): boolean {
	if (status !== 400 && status !== 422) return false;
	if (!payload || typeof payload !== "object") return false;
	const detail = "error" in payload ? payload.error : payload;
	if (!detail || typeof detail !== "object") return false;
	const { type, code, param, message } = detail as Record<string, unknown>;
	if (type && type !== "error" && type !== "invalid_request_error" && type !== "validation_error") return false;
	if (
		code &&
		![
			"invalid_request_error",
			"invalid_value",
			"unsupported_value",
			"unsupported_parameter",
			"unknown_parameter",
			"invalid_parameter",
		].includes(String(code))
	)
		return false;
	const text = typeof message === "string" ? message : "";
	const field = typeof param === "string" ? param : "";
	if (
		!/unsupported|not (?:supported|allowed|permitted|recognized)|does not support|unknown (?:parameter|field|beta|block)|unrecognized|extra inputs are not permitted/i.test(
			text,
		) &&
		!/^(unsupported_value|unsupported_parameter|unknown_parameter)$/.test(String(code))
	)
		return false;
	if (api === "claude")
		return /\b(inline-tools-2026-09-15|tool_addition|tool_removal|tool_reference|defer_loading)\b|mid-conversation system|messages[.[\]0-9]+role.*system/i.test(
			`${field} ${text}`,
		);
	if (/^tool_choice(?:[.[]|$)/.test(field)) return true;
	if (field && !/^input[.[\]0-9]+role$/.test(field)) return false;
	return /\ballowed_tools\b|\btool_choice\b|input[.[\]0-9]+role.*(developer|system)|(?:developer|system) (?:role|messages?)/i.test(
		`${field} ${text}`,
	);
}

/** Only opening guidance can precede the first user without crossing a reply or tool result.
 * Keep no-tool controls inline: Claude must withdraw its one non-deferred tool there. */
export function openingControl(prefix: ProviderPrefix | undefined, messages: Context["messages"]) {
	const first = prefix?.controls[0];
	if (!first?.active.length || first.before === 0) return undefined;
	return messages.slice(0, first.before).every((message) => message.role === "user") ? first : undefined;
}

/** The catalog, controls and selector form one unit. Never send a partial projection. */
export function usablePrefix(
	model: Model<string>,
	context: Context,
	options?: StreamOptions,
): ProviderPrefix | undefined {
	const prefix = context.providerPrefix;
	if (!prefix || resolvePromptCacheRetention(model, options?.cacheRetention) === "none") return undefined;
	if (options?.sessionId && rejected.get(options.sessionId)?.has(route(model))) return undefined;
	const names = new Set(prefix.tools.map((tool) => tool.name));
	if (!names.size || names.size !== prefix.tools.length || !prefix.systemPrompt) return undefined;
	let previous = -1;
	for (const { before, instructions, active } of prefix.controls) {
		if (before <= previous || (before !== context.messages.length && context.messages[before]?.role !== "assistant"))
			return undefined;
		if (!instructions || active.some((name) => !names.has(name)) || new Set(active).size !== active.length)
			return undefined;
		previous = before;
	}
	const active = prefix.controls.at(-1)?.active;
	const tools = context.tools ?? [];
	if (!active || tools.length !== active.length || tools.some((tool, i) => tool.name !== active[i])) return undefined;
	return prefix;
}
