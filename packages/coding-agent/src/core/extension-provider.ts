import type { ApiProvider, Context } from "@hansjm10/volt-ai";

/**
 * `provider`, which an extension registers, with messages of its own in each request. A request carries the
 * session's messages, so a provider that edits them in place would change the session. Built-in providers do not
 * edit them, and are registered without this copy.
 */
export function withOwnMessages(provider: ApiProvider): ApiProvider {
	// Only the messages: a context's tools hold functions, which cannot be cloned.
	const own = (context: Context): Context => ({ ...context, messages: structuredClone(context.messages) });
	return {
		api: provider.api,
		stream: (model, context, options) => provider.stream(model, own(context), options),
		streamSimple: (model, context, options) => provider.streamSimple(model, own(context), options),
		// The client reads the presence of a refresh as support for it.
		...(provider.refreshPromptCache === undefined
			? {}
			: {
					refreshPromptCache: (model, context, options) =>
						provider.refreshPromptCache!(model, own(context), options),
				}),
		...(provider.canRefreshPromptCache === undefined
			? {}
			: { canRefreshPromptCache: (model, options) => provider.canRefreshPromptCache!(model, options) }),
	};
}
