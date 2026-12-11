import { type GenerateContentParameters, type GenerateContentResponse, GoogleGenAI } from "@google/genai";
import { missingApiKeyError } from "../stream/provider-errors.ts";
import { createProviderStream } from "../stream/runner.ts";
import type { Context, Model, SimpleStreamOptions, StreamFunction } from "../types.ts";
import type { AssistantMessageEventStream } from "../utils/event-stream.ts";
import {
	buildGoogleParams,
	type GoogleRequestOptions,
	type GoogleStreamStop,
	type GoogleUsageReport,
	getGoogleSimpleThinking,
	mapGoogleStopReason,
	mapGoogleUsage,
	parseGoogleStream,
} from "./google-shared.ts";
import { buildBaseOptions } from "./simple-options.ts";

export type GoogleOptions = GoogleRequestOptions;

export const streamGoogle: StreamFunction<"google-generative-ai", GoogleOptions> = createProviderStream<
	"google-generative-ai",
	GoogleOptions,
	GenerateContentParameters,
	AsyncIterable<GenerateContentResponse>,
	GoogleStreamStop,
	GoogleUsageReport
>({
	buildRequest({ model, context, options }) {
		const apiKey = options.apiKey;
		if (!apiKey) throw missingApiKeyError(model.provider);
		const client = createClient(model, apiKey, options.headers);
		const payload = buildGoogleParams(model, context, options);
		return {
			payload,
			send: async (params) => ({ body: await client.models.generateContentStream(params) }),
		};
	},
	parse: (googleStream, sink) => parseGoogleStream(googleStream, sink),
	mapStopReason: (stop) => mapGoogleStopReason(stop, "Google"),
	mapUsage: (report, { model }) => mapGoogleUsage(report, model),
});

export const streamSimpleGoogle: StreamFunction<"google-generative-ai", SimpleStreamOptions> = (
	model: Model<"google-generative-ai">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey;
	if (!apiKey) throw missingApiKeyError(model.provider);

	const base = buildBaseOptions(model, options, apiKey);
	return streamGoogle(model, context, {
		...base,
		thinking: getGoogleSimpleThinking(model, options),
	} satisfies GoogleOptions);
};

function createClient(
	model: Model<"google-generative-ai">,
	apiKey?: string,
	optionsHeaders?: Record<string, string>,
): GoogleGenAI {
	const httpOptions: { baseUrl?: string; apiVersion?: string; headers?: Record<string, string> } = {};
	if (model.baseUrl) {
		httpOptions.baseUrl = model.baseUrl;
		httpOptions.apiVersion = ""; // baseUrl already includes version path, don't append
	}
	if (model.headers || optionsHeaders) {
		httpOptions.headers = { ...model.headers, ...optionsHeaders };
	}

	return new GoogleGenAI({
		apiKey,
		httpOptions: Object.keys(httpOptions).length > 0 ? httpOptions : undefined,
	});
}
