export interface FakeOpenAIState<TParams = unknown, TClientOptions = unknown, TChunk = unknown> {
	lastParams: TParams | undefined;
	lastClientOptions: TClientOptions | undefined;
	requestOptions: unknown[];
	chunks: TChunk[] | undefined;
	failures: unknown[];
	reset(): void;
}

const DEFAULT_STOP_CHUNK = {
	id: "chatcmpl-test",
	choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
	usage: {
		prompt_tokens: 1,
		completion_tokens: 1,
		prompt_tokens_details: { cached_tokens: 0 },
		completion_tokens_details: { reasoning_tokens: 0 },
	},
};

export function createFakeOpenAIState<TParams = unknown, TClientOptions = unknown, TChunk = unknown>(options?: {
	defaultChunks?: readonly unknown[];
}): FakeOpenAIState<TParams, TClientOptions, TChunk> & { readonly defaultChunks: readonly unknown[] } {
	const defaultChunks: readonly unknown[] = options?.defaultChunks ?? [DEFAULT_STOP_CHUNK];
	return {
		lastParams: undefined,
		lastClientOptions: undefined,
		requestOptions: [],
		chunks: undefined,
		failures: [],
		defaultChunks,
		reset() {
			this.lastParams = undefined;
			this.lastClientOptions = undefined;
			this.requestOptions = [];
			this.chunks = undefined;
			this.failures = [];
		},
	};
}

export function createFakeOpenAICompletionsClient<TParams, TClientOptions, TChunk>(
	state: FakeOpenAIState<TParams, TClientOptions, TChunk> & { readonly defaultChunks: readonly unknown[] },
	clientOptions?: TClientOptions,
) {
	if (clientOptions !== undefined) {
		state.lastClientOptions = clientOptions;
	}
	return {
		chat: {
			completions: {
				create: (params: TParams, requestOptions?: unknown) => {
					state.lastParams = params;
					state.requestOptions.push(requestOptions);
					const failure = state.failures.shift();
					if (failure !== undefined) {
						const rejected = Promise.reject(failure);
						rejected.catch(() => {});
						return Object.assign(rejected, { withResponse: () => rejected });
					}
					const chunks = state.chunks ?? state.defaultChunks;
					const stream = {
						async *[Symbol.asyncIterator]() {
							for (const chunk of chunks) {
								yield chunk;
							}
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		},
	};
}
