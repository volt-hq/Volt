# @hansjm10/volt-ai

Unified LLM API with automatic model discovery, provider configuration, token and cost tracking, and simple context persistence and hand-off to other models mid-session.

Maintained and distributed as part of Volt by [Jordan Hans](https://github.com/hansjm10).
Volt is derived from [Mario Zechner's Pi project](https://github.com/badlogic/pi-mono)
under the MIT License.

**Note**: This library only includes models that support tool calling (function calling), as this is essential for agentic workflows.

## Table of Contents

- [Supported Providers](#supported-providers)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Clients and Credentials](#clients-and-credentials)
- [Tools](#tools)
  - [Defining Tools](#defining-tools)
  - [Handling Tool Calls](#handling-tool-calls)
  - [Streaming Tool Calls with Partial JSON](#streaming-tool-calls-with-partial-json)
  - [Validating Tool Arguments](#validating-tool-arguments)
  - [Complete Event Reference](#complete-event-reference)
- [Image Input](#image-input)
- [Image Generation](#image-generation)
  - [Basic Image Generation](#basic-image-generation)
  - [Notes and Limitations](#notes-and-limitations)
- [Thinking/Reasoning](#thinkingreasoning)
  - [Unified Interface](#unified-interface-streamsimplecompletesimple)
  - [Provider-Specific Options](#provider-specific-options-streamcomplete)
  - [Streaming Thinking Content](#streaming-thinking-content)
- [Inference Speed](#inference-speed)
- [Stop Reasons](#stop-reasons)
- [Error Handling](#error-handling)
  - [Aborting Requests](#aborting-requests)
  - [Continuing After Abort](#continuing-after-abort)
- [APIs, Models, and Providers](#apis-models-and-providers)
  - [Providers and Models](#providers-and-models)
  - [Querying Providers and Models](#querying-providers-and-models)
  - [Custom Models](#custom-models)
  - [OpenAI Compatibility Settings](#openai-compatibility-settings)
  - [Type Safety](#type-safety)
- [Replaying Conversation History](#replaying-conversation-history)
- [Cross-Provider Handoffs](#cross-provider-handoffs)
- [Context Serialization](#context-serialization)
  - [Message and Model Schemas](#message-and-model-schemas)
- [Browser Usage](#browser-usage)
  - [Browser Compatibility Notes](#browser-compatibility-notes)
  - [API Keys](#api-keys)
  - [Provider-Scoped Environment Overrides](#provider-scoped-environment-overrides)
- [OAuth Providers](#oauth-providers)
  - [Vertex AI](#vertex-ai)
  - [Programmatic OAuth](#programmatic-oauth)
  - [Login Flow Example](#login-flow-example)
  - [Using OAuth Tokens](#using-oauth-tokens)
  - [Subscription Usage](#subscription-usage)
  - [Provider Notes](#provider-notes)
- [License](#license)

## Supported Providers

- **OpenAI**
- **Ant Ling**
- **Azure OpenAI (Responses)**
- **OpenAI Codex** (ChatGPT Plus/Pro subscription, requires OAuth, see below)
- **DeepSeek**
- **NVIDIA NIM**
- **Anthropic**
- **Google**
- **Vertex AI** (Gemini via Vertex AI)
- **Mistral**
- **Groq**
- **Cerebras**
- **Cloudflare AI Gateway**
- **Cloudflare Workers AI**
- **xAI**
- **OpenRouter**
- **Vercel AI Gateway**
- **ZAI** (with separate Coding Plan China provider)
- **MiniMax**
- **Together AI**
- **GitHub Copilot** (requires OAuth, see below)
- **Amazon Bedrock**
- **OpenCode Zen**
- **OpenCode Go**
- **Fireworks** (uses Anthropic-compatible API)
- **Kimi For Coding** (Moonshot AI, uses Anthropic-compatible API)
- **Xiaomi MiMo** (uses Anthropic-compatible API; defaults to API billing endpoint, with separate Token Plan providers for `cn`/`ams`/`sgp` regions)
- **Any OpenAI-compatible API**: Ollama, vLLM, LM Studio, etc.

## Installation

```bash
npm install @hansjm10/volt-ai
```

TypeBox exports are re-exported from `@hansjm10/volt-ai`: `Type`, `Static`, and `TSchema`.

## Quick Start

```typescript check
import {
  builtInModels,
  builtInProviders,
  Context,
  createAiClient,
  getModel,
  StringEnum,
  Tool,
  Type,
} from '@hansjm10/volt-ai';

// A client streams through the API implementations it is given
const client = createAiClient({
  providers: builtInProviders(),
  models: builtInModels(),
  credentials: { resolve: async () => ({ apiKey: process.env.OPENAI_API_KEY }) },
});

// Fully typed with auto-complete support for both providers and models
const model = getModel('openai', 'gpt-4o-mini');

// Define tools with TypeBox schemas for type safety and validation
const tools: Tool[] = [{
  name: 'get_time',
  description: 'Get the current time',
  parameters: Type.Object({
    timezone: Type.Optional(Type.String({ description: 'Optional timezone (e.g., America/New_York)' }))
  })
}];

// Build a conversation context (easily serializable and transferable between models)
const context: Context = {
  systemPrompt: 'You are a helpful assistant.',
  messages: [{ role: 'user', content: 'What time is it?', timestamp: Date.now() }],
  tools
};

// Option 1: Streaming with all event types
const s = client.stream(model, context);

for await (const event of s) {
  switch (event.type) {
    case 'start':
      console.log(`Starting with ${event.snapshot.model}`);
      break;
    case 'text_start':
      console.log('\n[Text started]');
      break;
    case 'text_delta':
      process.stdout.write(event.delta);
      break;
    case 'text_end':
      console.log('\n[Text ended]');
      break;
    case 'thinking_start':
      console.log('[Model is thinking...]');
      break;
    case 'thinking_delta':
      process.stdout.write(event.delta);
      break;
    case 'thinking_end':
      console.log('[Thinking complete]');
      break;
    case 'toolcall_start':
      console.log(`\n[Tool call started: index ${event.contentIndex}]`);
      break;
    case 'toolcall_delta':
      // Partial tool arguments are being streamed
      const partialCall = event.snapshot.content[event.contentIndex];
      if (partialCall.type === 'toolCall') {
        console.log(`[Streaming args for ${partialCall.name}]`);
      }
      break;
    case 'toolcall_end':
      console.log(`\nTool called: ${event.toolCall.name}`);
      console.log(`Arguments: ${JSON.stringify(event.toolCall.arguments)}`);
      break;
    case 'done':
      console.log(`\nFinished: ${event.reason}`);
      break;
    case 'error':
      console.error(`Error: ${event.error}`);
      break;
  }
}

// Get the final message after streaming, add it to the context
const finalMessage = await s.result();
context.messages.push(finalMessage);

// Handle tool calls if any
const toolCalls = finalMessage.content.filter(b => b.type === 'toolCall');
for (const call of toolCalls) {
  // Execute the tool
  const result = call.name === 'get_time'
    ? new Date().toLocaleString('en-US', {
        timeZone: typeof call.arguments.timezone === 'string' ? call.arguments.timezone : 'UTC',
        dateStyle: 'full',
        timeStyle: 'long'
      })
    : 'Unknown tool';

  // Add tool result to context (supports text and images)
  context.messages.push({
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text: result }],
    isError: false,
    timestamp: Date.now()
  });
}

// Continue if there were tool calls
if (toolCalls.length > 0) {
  const continuation = await client.complete(model, context);
  context.messages.push(continuation);
  console.log('After tool execution:', continuation.content);
}

console.log(`Total tokens: ${finalMessage.usage.input} in, ${finalMessage.usage.output} out`);
console.log(`Cost: $${finalMessage.usage.cost.total.toFixed(4)}`);

// Option 2: Get complete response without streaming
const response = await client.complete(model, context);

for (const block of response.content) {
  if (block.type === 'text') {
    console.log(block.text);
  } else if (block.type === 'toolCall') {
    console.log(`Tool: ${block.name}(${JSON.stringify(block.arguments)})`);
  }
}
```

## Clients and Credentials

`createAiClient()` returns a client that owns its API-provider registry, model catalog, OAuth-provider registry, and image-provider registry. Clients share no state, and nothing is registered as an import side effect: pass the built-ins explicitly.

```typescript
import { builtInImagesProviders, builtInModels, builtInProviders, createAiClient } from '@hansjm10/volt-ai';
import { builtInOAuthProviders } from '@hansjm10/volt-ai/oauth';

const client = createAiClient({
  providers: builtInProviders(),          // API implementations, keyed by model.api
  models: builtInModels(),                // the generated model catalog
  oauthProviders: builtInOAuthProviders(),
  imagesProviders: builtInImagesProviders(),
  credentials: {
    // Consulted before each request. Reject to fail the request with an `auth` error.
    async resolve({ model, signal }) {
      return { apiKey: await lookUpKey(model.provider, signal) };
    },
  },
});

client.stream(model, context);           // also complete, streamSimple, completeSimple
client.getModel('openai', 'gpt-4o-mini'); // catalog lookup; getModels(provider?), setModels(models)
client.registerProvider(myApiProvider);  // replaces any provider registered for the same api
client.unregisterProvider('my-api');
```

The client methods are bound, so `client.streamSimple` can be passed as a stream function. Request options take precedence over resolved credentials: a resolved `apiKey` fills a request that has none, and resolved `headers` and `env` merge under the request's own per key. Without a credential source, a request uses only the `apiKey` in its options.

The examples below use the `client` from [Quick Start](#quick-start).

## Tools

Tools enable LLMs to interact with external systems. This library uses TypeBox schemas for type-safe tool definitions with automatic validation using TypeBox's built-in validator and value conversion utilities. TypeBox schemas can be serialized and deserialized as plain JSON, making them ideal for distributed systems.

### Defining Tools

```typescript check
import { Type, Tool, StringEnum } from '@hansjm10/volt-ai';

// Define tool parameters with TypeBox
const weatherTool: Tool = {
  name: 'get_weather',
  description: 'Get current weather for a location',
  parameters: Type.Object({
    location: Type.String({ description: 'City name or coordinates' }),
    units: StringEnum(['celsius', 'fahrenheit'], { default: 'celsius' })
  })
};

// Note: For Google API compatibility, use StringEnum helper instead of Type.Enum
// Type.Enum generates anyOf/const patterns that Google doesn't support

const bookMeetingTool: Tool = {
  name: 'book_meeting',
  description: 'Schedule a meeting',
  parameters: Type.Object({
    title: Type.String({ minLength: 1 }),
    startTime: Type.String({ format: 'date-time' }),
    endTime: Type.String({ format: 'date-time' }),
    attendees: Type.Array(Type.String({ format: 'email' }), { minItems: 1 })
  })
};
```

### Handling Tool Calls

Tool results use content blocks and can include both text and images:

```typescript
import { readFileSync } from 'fs';

const context: Context = {
  messages: [{ role: 'user', content: 'What is the weather in London?', timestamp: Date.now() }],
  tools: [weatherTool]
};

const response = await client.complete(model, context);

// Check for tool calls in the response
for (const block of response.content) {
  if (block.type === 'toolCall') {
    // Execute your tool with the arguments
    // See "Validating Tool Arguments" section for validation
    const result = await executeWeatherApi(block.arguments);

    // Add tool result with text content
    context.messages.push({
      role: 'toolResult',
      toolCallId: block.id,
      toolName: block.name,
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: false,
      timestamp: Date.now()
    });
  }
}

// Tool results can also include images (for vision-capable models)
const imageBuffer = readFileSync('chart.png');
context.messages.push({
  role: 'toolResult',
  toolCallId: 'tool_xyz',
  toolName: 'generate_chart',
  content: [
    { type: 'text', text: 'Generated chart showing temperature trends' },
    { type: 'image', data: imageBuffer.toString('base64'), mimeType: 'image/png' }
  ],
  isError: false,
  timestamp: Date.now()
});
```

#### Tool Call IDs

Every tool call has an `id` that no other call of its response or of `context.messages` has. A call keeps the ID the provider sent, exactly as sent. A call whose ID is missing, empty, or taken by another call gets a fresh one of letters and digits instead. An ID can arrive after the call started, so take it from `toolcall_end` or the final message, and use it as the `toolCallId` of the result.

IDs are checked against the context of the request. When the context no longer holds every call of the conversation, such as after a compaction or a failed response you dropped, supply the other IDs with `usedToolCallIds`. It is called at the first tool call of a response:

```typescript
const stream = client.stream(model, context, {
  usedToolCallIds: () => droppedCalls.map((call) => call.id)
});
```

### Streaming Tool Calls with Partial JSON

During streaming, tool call arguments are progressively parsed as they arrive. This enables real-time UI updates before the complete arguments are available:

```typescript check ai_request
const s = client.stream(model, context);

for await (const event of s) {
  if (event.type === 'toolcall_delta') {
    const toolCall = event.snapshot.content[event.contentIndex];

    // toolCall.arguments contains partially parsed JSON during streaming
    // This allows for progressive UI updates
    if (toolCall.type === 'toolCall' && toolCall.arguments) {
      // BE DEFENSIVE: arguments may be incomplete
      // Example: Show file path being written even before content is complete
      if (toolCall.name === 'write_file' && toolCall.arguments.path) {
        console.log(`Writing to: ${toolCall.arguments.path}`);

        // Content might be partial or missing
        if (typeof toolCall.arguments.content === 'string') {
          console.log(`Content preview: ${toolCall.arguments.content.substring(0, 100)}...`);
        }
      }
    }
  }

  if (event.type === 'toolcall_end') {
    // Here toolCall.arguments is complete (but not yet validated)
    const toolCall = event.toolCall;
    console.log(`Tool completed: ${toolCall.name}`, toolCall.arguments);
  }
}
```

**Important notes about partial tool arguments:**
- During `toolcall_delta` events, `arguments` contains the best-effort parse of partial JSON
- Fields may be missing or incomplete - always check for existence before use
- String values may be truncated mid-word
- Arrays may be incomplete
- Nested objects may be partially populated
- At minimum, `arguments` will be an empty object `{}`, never `undefined`
- The Google provider does not support function call streaming. Instead, you will receive a single `toolcall_delta` event with the full arguments.

### Validating Tool Arguments

When using `runAgentLoop`, tool arguments are automatically validated against your TypeBox schemas before execution. If validation fails, the error is returned to the model as a tool result, allowing it to retry.

When implementing your own tool execution loop with `stream()` or `complete()`, find the tool by name and validate its arguments with `validateToolArguments` before passing them to it:

```typescript
import { validateToolArguments, Tool } from '@hansjm10/volt-ai';

const tools: Tool[] = [weatherTool, calculatorTool];
const s = client.stream(model, { messages, tools });

for await (const event of s) {
  if (event.type === 'toolcall_end') {
    const toolCall = event.toolCall;

    try {
      const tool = tools.find((t) => t.name === toolCall.name);
      if (!tool) throw new Error(`Tool "${toolCall.name}" not found`);

      // Validate arguments against the tool's schema (throws on invalid args)
      const validatedArgs = validateToolArguments(tool, toolCall);
      const result = await executeMyTool(toolCall.name, validatedArgs);
      // ... add tool result to context
    } catch (error) {
      // Unknown tool or invalid arguments - return error as tool result so model can retry
      context.messages.push({
        role: 'toolResult',
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
        timestamp: Date.now()
      });
    }
  }
}
```

### Complete Event Reference

All streaming events emitted during assistant message generation:

| Event Type | Description | Key Properties |
|------------|-------------|----------------|
| `start` | Stream begins | `seq`, `snapshot`, `toolState` |
| `text_start` | Text block starts | `contentIndex`, `snapshot`, `toolState` |
| `text_delta` | Text chunk received | `delta`, `contentIndex`, `snapshot`, `toolState` |
| `text_end` | Text block complete | `content`, `contentIndex`, `snapshot`, `toolState` |
| `thinking_start` | Thinking block starts | `contentIndex`, `snapshot`, `toolState` |
| `thinking_delta` | Thinking chunk received | `delta`, `contentIndex`, `snapshot`, `toolState` |
| `thinking_end` | Thinking block complete | `content`, `contentIndex`, `snapshot`, `toolState` |
| `toolcall_start` | Tool call begins | `contentIndex`, `id`, `name`, `snapshot`, `toolState` |
| `toolcall_delta` | Tool arguments streaming | `argsTextDelta`, `contentIndex`, `snapshot`, `toolState` |
| `toolcall_end` | Tool call complete | `toolCall`, `contentIndex`, `snapshot`, `toolState` |
| `done` | Stream complete | `seq`, `reason` ("stop", "length", or "toolUse"), `message` |
| `error` | Stream failed or aborted | `seq`, `reason` ("error" or "aborted"), `error` |

Streaming events for different content blocks are not guaranteed to be contiguous. Providers may emit deltas for text, thinking, and tool calls in the same upstream chunk, and volt may surface corresponding events interleaved, for example `text_start`, `text_delta`, `toolcall_start`, `text_delta`, `toolcall_delta`. Consumers must use `contentIndex` to associate each delta/end event with its block and must not assume that a block's `*_start`/`*_delta`/`*_end` sequence is uninterrupted by events for other blocks.

A consumer that reads more slowly than the provider produces receives fewer delta events. Consecutive queued `text_delta`, `thinking_delta`, or `toolcall_delta` events for one block are delivered as one event: its `delta` (or `argsTextDelta`) is their concatenation, and its `seq`, `snapshot`, and `toolState` are those of the newest. Append each delta as it arrives and do not count delta events. `seq` strictly increases across a stream and can skip values. Start, end, `done`, and `error` events are never combined or reordered.

## Image Input

Models with vision capabilities can process images. You can check if a model supports images via the `input` property. If you pass images to a non-vision model, they are silently ignored.

```typescript check ai
import { readFileSync } from 'fs';
import { getModel } from '@hansjm10/volt-ai';

const model = getModel('openai', 'gpt-4o-mini');

// Check if model supports images
if (model.input.includes('image')) {
  console.log('Model supports vision');
}

const imageBuffer = readFileSync('image.png');
const base64Image = imageBuffer.toString('base64');

const response = await client.complete(model, {
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', data: base64Image, mimeType: 'image/png' }
    ],
    timestamp: Date.now()
  }]
});

// Access the response
for (const block of response.content) {
  if (block.type === 'text') {
    console.log(block.text);
  }
}
```

## Image Generation

Image generation uses a separate API surface from text/chat generation. Use `getImageModel()` to look up an image-generation model, and `generateImages()` to get the final result.

Do not use `stream()` or `complete()` for image generation. Image generation is a one-shot API: `generateImages()` waits for the provider response and returns the final `AssistantImages` result.

### Basic Image Generation

```typescript check ai
import { getImageModel } from '@hansjm10/volt-ai';

const model = getImageModel('openrouter', 'google/gemini-2.5-flash-image');

const result = await client.generateImages(model, {
  input: [{ type: 'text', text: 'Generate a red circle on a plain white background.' }]
}, {
  apiKey: process.env.OPENROUTER_API_KEY
});

for (const block of result.output) {
  if (block.type === 'text') {
    console.log(block.text);
  } else if (block.type === 'image') {
    console.log(block.mimeType);
    console.log(block.data.substring(0, 32));
  }
}
```

Some models also support image input:

```typescript check ai_images
import { readFileSync } from 'fs';

const imageBuffer = readFileSync('input.png');
const result = await client.generateImages(model, {
  input: [
    { type: 'text', text: 'Create a variation of this image with a blue background.' },
    { type: 'image', data: imageBuffer.toString('base64'), mimeType: 'image/png' }
  ]
}, {
  apiKey: process.env.OPENROUTER_API_KEY
});
```

Check capabilities on the model metadata:

```typescript check ai_images
console.log(model.input);   // ['text', 'image']
console.log(model.output);  // ['image'] or ['image', 'text']
```

### Notes and Limitations

- Use `getImageModel(...)`, not `getModel(...)`.
- Use `generateImages()`, not `stream()` / `complete()`.
- Image-generation models do not participate in tool calling.
- Outputs are returned in `AssistantImages.output` and can include both base64-encoded `ImageContent` blocks and `TextContent` blocks.
- Some models return only images, others return images plus text. Check `model.output`.
- Some models accept image input, others are text-to-image only. Check `model.input`.
- Like the streaming APIs, image generation supports options such as `apiKey`, `signal`, `headers`, `onPayload`, and `onResponse`, and results may include `stopReason`, `responseId`, and `usage`.
- If you want a model to analyze images in a conversation or call tools, use the regular `stream()` / `complete()` APIs with a model that supports image input.
- At the moment, image generation is available through only one provider, OpenRouter.

## Thinking/Reasoning

Many models support thinking/reasoning capabilities where they can show their internal thought process. You can check if a model supports reasoning via the `reasoning` property. If you pass reasoning options to a non-reasoning model, they are silently ignored.

### Unified Interface (streamSimple/completeSimple)

```typescript check ai
import { getModel } from '@hansjm10/volt-ai';

// Many models across providers support thinking/reasoning
const model = getModel('anthropic', 'claude-sonnet-4-6');
// or getModel('openai', 'gpt-5.4-mini');
// or getModel('google', 'gemini-2.5-flash');
// or getModel('xai', 'grok-code-fast-1');
// or getModel('groq', 'openai/gpt-oss-20b');
// or getModel('cerebras', 'gpt-oss-120b');
// or getModel('openrouter', 'z-ai/glm-4.5v');

// Check if model supports reasoning
if (model.reasoning) {
  console.log('Model supports reasoning/thinking');
}

// Use the simplified reasoning option
const response = await client.completeSimple(model, {
  messages: [{ role: 'user', content: 'Solve: 2x + 5 = 13', timestamp: Date.now() }]
}, {
  reasoning: 'medium'  // 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
});

// Access thinking and text blocks
for (const block of response.content) {
  if (block.type === 'thinking') {
    console.log('Thinking:', block.thinking);
  } else if (block.type === 'text') {
    console.log('Response:', block.text);
  }
}
```

### Provider-Specific Options (stream/complete)

For fine-grained control, use the provider-specific options:

```typescript check ai_context
import { getModel } from '@hansjm10/volt-ai';

// OpenAI Reasoning (o1, o3, gpt-5)
const openaiModel = getModel('openai', 'gpt-5.4-mini');
await client.complete(openaiModel, context, {
  reasoningEffort: 'medium',
  reasoningSummary: 'detailed'  // OpenAI Responses API only
});

// Anthropic Thinking (Claude Haiku 4.5)
const anthropicModel = getModel('anthropic', 'claude-haiku-4-5');
await client.complete(anthropicModel, context, {
  thinkingEnabled: true,
  thinkingBudgetTokens: 8192  // Optional token limit
});

// Google Gemini Thinking
const googleModel = getModel('google', 'gemini-2.5-flash');
await client.complete(googleModel, context, {
  thinking: {
    enabled: true,
    budgetTokens: 8192  // -1 for dynamic, 0 to disable
  }
});
```

### Streaming Thinking Content

When streaming, thinking content is delivered through specific events:

```typescript check ai_request
const s = client.streamSimple(model, context, { reasoning: 'high' });

for await (const event of s) {
  switch (event.type) {
    case 'thinking_start':
      console.log('[Model started thinking]');
      break;
    case 'thinking_delta':
      process.stdout.write(event.delta);  // Stream thinking content
      break;
    case 'thinking_end':
      console.log('\n[Thinking complete]');
      break;
  }
}
```

## Inference Speed

`streamSimple()` and `completeSimple()` accept `inferenceSpeed: "standard" | "fast"`. Use `supportsFastInference(model)` to decide whether to expose the control for a selected model.

```typescript check ai_context
import { getModel, supportsFastInference } from '@hansjm10/volt-ai';

const model = getModel('openai', 'gpt-5.4');
if (supportsFastInference(model)) {
  const response = await client.completeSimple(model, context, {
    inferenceSpeed: 'fast'
  });

  console.log(response.usage.serviceTier);
  // { requested: 'priority', effective: 'priority' }
}
```

For eligible models on the canonical OpenAI Responses and OpenAI Codex endpoints, `"fast"` sends `service_tier: "priority"` and `"standard"` sends `service_tier: "default"`. Unsupported models, providers, and custom gateways omit the service tier. Fast mode does not change reasoning effort.

OpenAI may return a different effective tier than requested. `usage.serviceTier.requested` records the request and `usage.serviceTier.effective` records the response tier. Direct OpenAI costs use the effective tier and the published Priority rates; OpenAI Codex cost accounting preserves its request-tier policy while still exposing the raw response tier.

## Stop Reasons

Every `AssistantMessage` includes a `stopReason` field that indicates how the generation ended:

- `"stop"` - Normal completion, the model finished its response
- `"length"` - Output hit the maximum token limit
- `"toolUse"` - Model is calling tools and expects tool results
- `"error"` - An error occurred during generation
- `"aborted"` - Request was cancelled via abort signal

`AssistantMessage` may also include `responseId`, a provider-specific upstream response or message identifier when the underlying API exposes one. Do not assume it is always present across providers.

## Error Handling

When a request ends with an error (including aborts and tool call validation errors), the streaming API emits an error event:

```typescript check ai_request
const stream = client.stream(model, context);

// In streaming
for await (const event of stream) {
  if (event.type === 'error') {
    // event.reason is either "error" or "aborted"
    // event.error is the AssistantMessage with partial content
    console.error(`Error (${event.reason}):`, event.error.error?.message);
    console.log('Partial content:', event.error.content);
  }
}

// The final message will have the error details
const message = await stream.result();
if (message.stopReason === 'error' || message.stopReason === 'aborted') {
  console.error('Request failed:', message.error?.message);
  // message.content contains any partial content received before the error
  // message.usage contains partial token counts and costs
}
```

Every failed message carries a typed `error`: `{ kind, retryable, providerCode?, message }`. Providers set `kind` and `retryable` from HTTP status codes and provider error types, so callers can decide what to do without parsing text:

- `rate_limit`, `overloaded`, `server`, `network`, `timeout` are transient and `retryable`.
- `quota` (usage, billing, or credit limits), `auth`, `invalid_request`, `refusal`, and `unknown` are not.
- `context_overflow` means the request exceeds the context window; `isContextOverflow(message)` reports it, together with providers that overflow silently.
- `invalid_tool_call` means the response's tool calls were rejected before execution. Raw control characters inside JSON strings are escaped instead, and the message records a `repaired_tool_arguments` diagnostic with their code points. `stream_limit` means a local stream limit or processing failure stopped it; `aborted` means the caller aborted.

### Aborting Requests

The abort signal allows you to cancel in-progress requests. Aborted requests have `stopReason === 'aborted'`:

```typescript check ai
import { getModel } from '@hansjm10/volt-ai';

const model = getModel('openai', 'gpt-4o-mini');
const controller = new AbortController();

// Abort after 2 seconds
setTimeout(() => controller.abort(), 2000);

const s = client.stream(model, {
  messages: [{ role: 'user', content: 'Write a long story', timestamp: Date.now() }]
}, {
  signal: controller.signal
});

for await (const event of s) {
  if (event.type === 'text_delta') {
    process.stdout.write(event.delta);
  } else if (event.type === 'error') {
    // event.reason tells you if it was "error" or "aborted"
    console.log(`${event.reason === 'aborted' ? 'Aborted' : 'Error'}:`, event.error.error?.message);
  }
}

// Get results (may be partial if aborted)
const response = await s.result();
if (response.stopReason === 'aborted') {
  console.log('Request was aborted:', response.error?.message);
  console.log('Partial content received:', response.content);
  console.log('Tokens used:', response.usage);
}
```

### Continuing After Abort

Keep aborted messages in your history and continue in subsequent requests. Apply `applyReplayPolicy` to the history before each request: it drops the aborted turn, so the model continues from the last valid state (see [Replaying Conversation History](#replaying-conversation-history)):

```typescript check ai_model
import { applyReplayPolicy, Context } from '@hansjm10/volt-ai';

const context: Context = {
  messages: [
    { role: 'user', content: 'Explain quantum computing in detail', timestamp: Date.now() }
  ]
};

// First request gets aborted after 2 seconds
const controller1 = new AbortController();
setTimeout(() => controller1.abort(), 2000);

const partial = await client.complete(model, context, { signal: controller1.signal });

// Add the partial response to context
context.messages.push(partial);
context.messages.push({ role: 'user', content: 'Please continue', timestamp: Date.now() });

// Continue the conversation
const continuation = await client.complete(model, { ...context, messages: applyReplayPolicy(context.messages) });
```

### Debugging Provider Payloads

Use the `onPayload` callback to inspect the request payload sent to the provider. This is useful for debugging request formatting issues or provider validation errors.

```typescript check ai_request
const response = await client.complete(model, context, {
  onPayload: (payload) => {
    console.log('Provider payload:', JSON.stringify(payload, null, 2));
  }
});
```

The callback is supported by `stream`, `complete`, `streamSimple`, and `completeSimple`.

## APIs, Models, and Providers

Each client keeps a registry of API implementations. `builtInProviders()` supplies these built-in APIs:

- **`anthropic-messages`**: Anthropic Messages API (`streamAnthropic`, `AnthropicOptions`)
- **`google-generative-ai`**: Google Generative AI API (`streamGoogle`, `GoogleOptions`)
- **`google-vertex`**: Google Vertex AI API (`streamGoogleVertex`, `GoogleVertexOptions`)
- **`mistral-conversations`**: Mistral Conversations API (`streamMistral`, `MistralOptions`)
- **`openai-completions`**: OpenAI Chat Completions API (`streamOpenAICompletions`, `OpenAICompletionsOptions`)
- **`openai-responses`**: OpenAI Responses API (`streamOpenAIResponses`, `OpenAIResponsesOptions`)
- **`openai-codex-responses`**: OpenAI Codex Responses API (`streamOpenAICodexResponses`, `OpenAICodexResponsesOptions`)
- **`azure-openai-responses`**: Azure OpenAI Responses API (`streamAzureOpenAIResponses`, `AzureOpenAIResponsesOptions`)
- **`bedrock-converse-stream`**: Amazon Bedrock Converse API (`streamBedrock`, `BedrockOptions`)

### Faux provider for tests

`createFauxProvider()` creates a scripted in-memory API implementation for tests and demos. It is opt-in and not part of the built-in provider set: register it on a client like any other provider.

```typescript check
import {
  Context,
  createAiClient,
  createFauxProvider,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from '@hansjm10/volt-ai';

const faux = createFauxProvider({
  tokensPerSecond: 50 // optional
});
const client = createAiClient({ providers: [faux], models: faux.models });

const model = faux.getModel();
const context: Context = {
  messages: [{ role: 'user', content: 'Summarize package.json and then call echo', timestamp: Date.now() }]
};

faux.setResponses([
  fauxAssistantMessage([
    fauxThinking('Need to inspect package metadata first.'),
    fauxToolCall('echo', { text: 'package.json' })
  ], { stopReason: 'toolUse' })
]);

const first = await client.complete(model, context, {
  sessionId: 'session-1',
  cacheRetention: 'short'
});
context.messages.push(first);

context.messages.push({
  role: 'toolResult',
  toolCallId: first.content.find((block) => block.type === 'toolCall')!.id,
  toolName: 'echo',
  content: [{ type: 'text', text: 'package.json contents here' }],
  isError: false,
  timestamp: Date.now()
});

faux.setResponses([
  fauxAssistantMessage([
    fauxThinking('Now I can summarize the tool output.'),
    fauxText('Here is the summary.')
  ])
]);

const s = client.stream(model, context);
for await (const event of s) {
  console.log(event.type);
}

// Optional: multiple faux models for model-switching tests
const multiModel = createFauxProvider({
  models: [
    { id: 'faux-fast', reasoning: false },
    { id: 'faux-thinker', reasoning: true }
  ]
});
client.registerProvider(multiModel);
const thinker = multiModel.getModel('faux-thinker');

console.log(thinker?.reasoning);
console.log(faux.getPendingResponseCount());
console.log(faux.state.callCount);
client.unregisterProvider(multiModel.api);
```

Notes:
- Responses are consumed from a queue in request start order.
- If the queue is empty, the faux provider returns an assistant error message whose `error.message` is `"No more faux responses queued"`.
- Use `faux.setResponses([...])` to replace the remaining queue and `faux.appendResponses([...])` to add more responses.
- `faux.models` exposes all faux models. `faux.getModel()` returns the first one, and `faux.getModel(id)` returns a specific one.
- Use `fauxAssistantMessage(...)` for scripted assistant replies. Use `fauxText(...)`, `fauxThinking(...)`, and `fauxToolCall(...)` to build content blocks without filling in low-level fields manually.
- Each faux provider has a unique random `api` unless `api` is given, so separate fauxes never replace each other on a client.
- Usage is estimated at roughly 1 token per 4 characters. When `sessionId` is present and `cacheRetention` is not `"none"`, prompt cache reads and writes are simulated automatically.
- Tool call arguments stream incrementally via `toolcall_delta` chunks.
- By default, each streamed chunk is emitted on its own microtask. Set `tokensPerSecond` to pace chunk delivery in real time.
- The intended use is one deterministic scripted flow per faux provider. If you need independent concurrent flows, create separate faux providers.

### Providers and Models

A **provider** offers models through a specific API. For example:
- **Anthropic** models use the `anthropic-messages` API
- **Google** models use the `google-generative-ai` API
- **OpenAI** models use the `openai-responses` API
- **Mistral** models use the `mistral-conversations` API
- **xAI, Cerebras, Groq, NVIDIA NIM, Together AI, etc.** models use the `openai-completions` API (OpenAI-compatible)

### Querying Providers and Models

```typescript check
import { getProviders, getModels, getModel } from '@hansjm10/volt-ai';

// Get all available providers
const providers = getProviders();
console.log(providers); // ['openai', 'anthropic', 'google', 'xai', 'groq', ...]

// Get all models from a provider (fully typed)
const anthropicModels = getModels('anthropic');
for (const model of anthropicModels) {
  console.log(`${model.id}: ${model.name}`);
  console.log(`  API: ${model.api}`); // 'anthropic-messages'
  console.log(`  Context: ${model.contextWindow} tokens`);
  console.log(`  Vision: ${model.input.includes('image')}`);
  console.log(`  Reasoning: ${model.reasoning}`);
}

// Get a specific model (both provider and model ID are auto-completed in IDEs)
const model = getModel('openai', 'gpt-4o-mini');
console.log(`Using ${model.name} via ${model.api} API`);
```

### Custom Models

You can create custom models for local inference servers or custom endpoints:

```typescript check ai_context
import { Model } from '@hansjm10/volt-ai';

// Example: Ollama using OpenAI-compatible API
const ollamaModel: Model<'openai-completions'> = {
  id: 'llama-3.1-8b',
  name: 'Llama 3.1 8B (Ollama)',
  api: 'openai-completions',
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 32000
};

// Example: LiteLLM proxy with explicit compat settings
const litellmModel: Model<'openai-completions'> = {
  id: 'gpt-4o',
  name: 'GPT-4o (via LiteLLM)',
  api: 'openai-completions',
  provider: 'litellm',
  baseUrl: 'http://localhost:4000/v1',
  reasoning: false,
  input: ['text', 'image'],
  cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 16384,
  compat: {
    supportsStore: false,  // LiteLLM doesn't support the store field
  }
};

// Example: Custom endpoint with headers (bypassing Cloudflare bot detection)
const proxyModel: Model<'anthropic-messages'> = {
  id: 'claude-sonnet-4',
  name: 'Claude Sonnet 4 (Proxied)',
  api: 'anthropic-messages',
  provider: 'custom-proxy',
  baseUrl: 'https://proxy.example.com/v1',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  contextWindow: 200000,
  maxTokens: 8192,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    'X-Custom-Auth': 'bearer-token-here'
  }
};

// Use the custom model
const response = await client.stream(ollamaModel, context, {
  apiKey: 'dummy' // Ollama doesn't need a real key
});
```

Some OpenAI-compatible servers do not understand the `developer` role used for reasoning-capable models. For those providers, set `compat.supportsDeveloperRole` to `false` so the system prompt is sent as a `system` message instead. If the server also does not support `reasoning_effort`, set `compat.supportsReasoningEffort` to `false` too.

Use model-level `thinkingLevelMap` to describe model-specific thinking controls. Keys are volt thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Missing keys use provider defaults, string values are sent to the provider, and `null` marks a level unsupported.

This commonly applies to Ollama, vLLM, SGLang, and similar OpenAI-compatible servers. You can set `compat` at the provider level or per model.

```typescript check
import { Model } from '@hansjm10/volt-ai';

const ollamaReasoningModel: Model<'openai-completions'> = {
  id: 'gpt-oss:20b',
  name: 'GPT-OSS 20B (Ollama)',
  api: 'openai-completions',
  provider: 'ollama',
  baseUrl: 'http://localhost:11434/v1',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 32000,
  thinkingLevelMap: {
    minimal: null,
    low: null,
    medium: null,
    high: 'high',
    xhigh: null,
  },
  compat: {
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
  }
};
```

### Prompt Cache Metadata

Prompt-cache support belongs to the exact provider/API/model tuple, not the underlying model name. Built-in models expose verified capabilities through `promptCache`; custom models can declare the same metadata:

```typescript
promptCache: {
  modes: ['explicit'],
  retention: {
    short: { ttlSeconds: 300 },
    long: { ttlSeconds: 3600 }
  },
  refreshesOnHit: true
}
```

`modes` contains the cache modes Volt can control for that model. `retention.short` is required when metadata is present; `retention.long` enables the `long` request preference. Omit `ttlSeconds` when caching is supported but the provider does not publish a stable TTL. The duration describes the provider's retention policy, not a guaranteed cache hit.

When `cacheRetention` is `long` but the model has no long tier, Volt safely uses short retention. When `promptCache` is absent, Volt omits controllable cache keys, affinity headers, cache markers, and retention fields. A provider may still perform unavoidable automatic caching. On OpenAI and Azure GPT-5.6+, `cacheRetention: 'none'` selects explicit mode with no breakpoints to suppress implicit cache writes.

### OpenAI Compatibility Settings

The `openai-completions` API is implemented by many providers with minor differences. By default, the library auto-detects compatibility settings based on `baseUrl` for a small set of known OpenAI-compatible providers (Cerebras, xAI, Chutes, DeepSeek, NVIDIA NIM, Together AI, zAi, OpenCode, Cloudflare Workers AI, etc.). For custom proxies or unknown endpoints, you can override these settings via the `compat` field. For `openai-responses` models, the compat field supports Responses-specific flags.

```typescript
interface OpenAICompletionsCompat {
  supportsStore?: boolean;           // Whether provider supports the `store` field (default: true)
  supportsDeveloperRole?: boolean;   // Whether provider supports `developer` role vs `system` (default: true)
  supportsReasoningEffort?: boolean; // Whether provider supports `reasoning_effort` (default: true)
  supportsUsageInStreaming?: boolean; // Whether provider supports `stream_options: { include_usage: true }` (default: true)
  supportsStrictMode?: boolean;      // Whether provider supports `strict` in tool definitions (default: true)
  sendSessionAffinityHeaders?: boolean; // Whether to send `session_id`, `x-client-request-id`, and `x-session-affinity` from `sessionId` when caching is enabled (default: false)
  maxTokensField?: 'max_completion_tokens' | 'max_tokens';  // Which field name to use (default: max_completion_tokens)
  requiresToolResultName?: boolean;  // Whether tool results require the `name` field (default: false)
  requiresAssistantAfterToolResult?: boolean; // Whether tool results must be followed by an assistant message (default: false)
  requiresThinkingAsText?: boolean;  // Whether thinking blocks must be converted to text (default: false)
  requiresReasoningContentOnAssistantMessages?: boolean; // Whether all replayed assistant messages must include empty reasoning_content when reasoning is enabled (default: auto-detected for DeepSeek)
  thinkingFormat?: 'openai' | 'openrouter' | 'deepseek' | 'together' | 'zai' | 'qwen' | 'qwen-chat-template' | 'string-thinking' | 'ant-ling'; // Format for reasoning param: 'openai' uses reasoning_effort, 'openrouter' uses reasoning: { effort }, 'deepseek' uses thinking: { type } plus reasoning_effort when supported, 'together' uses reasoning: { enabled } plus reasoning_effort when supported, 'zai' uses enable_thinking, 'qwen' uses enable_thinking, 'qwen-chat-template' uses chat_template_kwargs.enable_thinking, 'string-thinking' uses top-level thinking, 'ant-ling' uses reasoning: { effort } only for mapped efforts (default: openai)
  cacheControlFormat?: 'anthropic';  // Anthropic-style cache_control on system prompt, last tool, and last user/assistant text content
  openRouterRouting?: OpenRouterRouting; // OpenRouter routing preferences (default: {})
  vercelGatewayRouting?: VercelGatewayRouting; // Vercel AI Gateway routing preferences (default: {})
}

interface OpenAIResponsesCompat {
  supportsDeveloperRole?: boolean;   // Whether provider supports `developer` role vs `system` (default: true)
  sendSessionIdHeader?: boolean;     // Whether to send `session_id` from `sessionId` when caching is enabled (default: true)
}
```

If `compat` is not set, the library falls back to URL-based detection. If `compat` is partially set, unspecified fields use the detected defaults. This is useful for:

- **LiteLLM proxies**: May not support `store` field
- **Custom inference servers**: May use non-standard field names
- **Self-hosted endpoints**: May have different feature support

### Type Safety

Models are typed by their API, which keeps the model metadata accurate. Provider-specific option types are enforced when you call the provider functions directly. The generic `stream` and `complete` functions accept `StreamOptions` with additional provider fields.

```typescript check ai_context
import { getModel, streamAnthropic, type AnthropicOptions } from '@hansjm10/volt-ai';

// TypeScript knows this is an Anthropic model
const claude = getModel('anthropic', 'claude-haiku-4-5');

const options: AnthropicOptions = {
  thinkingEnabled: true,
  thinkingBudgetTokens: 2048
};

await streamAnthropic(claude, context, options);
```

## Replaying Conversation History

Providers send the messages they are given. A stored history can hold turns that no provider accepts back as-is, so apply `applyReplayPolicy(messages)` to the message list before each request:

- Errored and aborted assistant turns are dropped together with the results of their tool calls. A later completed call may reuse an interrupted call's ID.
- A turn dropped because its tool call arguments were rejected (an `invalid_tool_arguments` diagnostic) is replaced by a user message explaining that none of its tool calls ran.
- Every tool call of a completed turn gets a result: a missing one is synthesized as an error result (`"No result provided"`) before the next user or assistant message, or at the end.

The function is pure: it does not mutate its input, returns retained messages by reference, and returns an equal result for an equal input. Applying it to its own output changes nothing. Keep the original history as the record; replay it for each request.

```typescript check ai_request
import { applyReplayPolicy } from '@hansjm10/volt-ai';

const response = await client.complete(model, { ...context, messages: applyReplayPolicy(context.messages) });
```

Model-dependent normalization stays inside the providers: images become placeholders for models without image input, tool call IDs are normalized for the target API, and thinking from another model becomes text (see [Cross-Provider Handoffs](#cross-provider-handoffs)).

## Cross-Provider Handoffs

The library supports seamless handoffs between different LLM providers within the same conversation. This allows you to switch models mid-conversation while preserving context, including thinking blocks, tool calls, and tool results.

### How It Works

When messages from one provider are sent to a different provider, the library automatically transforms them for compatibility:

- **User and tool result messages** are passed through unchanged
- **Assistant messages from the same provider/API** are preserved as-is
- **Assistant messages from different providers** have their thinking blocks converted to text with `<thinking>` tags
- **Tool calls and regular text** are preserved unchanged

### Example: Multi-Provider Conversation

```typescript check ai
import { getModel, Context } from '@hansjm10/volt-ai';

// Start with Claude
const claude = getModel('anthropic', 'claude-sonnet-4-6');
const context: Context = {
  messages: []
};

context.messages.push({ role: 'user', content: 'What is 25 * 18?', timestamp: Date.now() });
const claudeResponse = await client.complete(claude, context, {
  thinkingEnabled: true
});
context.messages.push(claudeResponse);

// Switch to GPT-5 - it will see Claude's thinking as <thinking> tagged text
const gpt5 = getModel('openai', 'gpt-5.4-mini');
context.messages.push({ role: 'user', content: 'Is that calculation correct?', timestamp: Date.now() });
const gptResponse = await client.complete(gpt5, context);
context.messages.push(gptResponse);

// Switch to Gemini
const gemini = getModel('google', 'gemini-2.5-flash');
context.messages.push({ role: 'user', content: 'What was the original question?', timestamp: Date.now() });
const geminiResponse = await client.complete(gemini, context);
```

### Provider Compatibility

All providers can handle messages from other providers, including:
- Text content
- Tool calls and tool results (including images in tool results)
- Thinking/reasoning blocks (transformed to tagged text for cross-provider compatibility)
- Histories with aborted turns, once replayed with `applyReplayPolicy`

This enables flexible workflows where you can:
- Start with a fast model for initial responses
- Switch to a more capable model for complex reasoning
- Use specialized models for specific tasks
- Maintain conversation continuity across provider outages

## Context Serialization

The `Context` object can be easily serialized and deserialized using standard JSON methods, making it simple to persist conversations, implement chat history, or transfer contexts between services:

```typescript check ai
import { Context, getModel } from '@hansjm10/volt-ai';

// Create and use a context
const context: Context = {
  systemPrompt: 'You are a helpful assistant.',
  messages: [
    { role: 'user', content: 'What is TypeScript?', timestamp: Date.now() }
  ]
};

const model = getModel('openai', 'gpt-4o-mini');
const response = await client.complete(model, context);
context.messages.push(response);

// Serialize the entire context
const serialized = JSON.stringify(context);
console.log('Serialized context size:', serialized.length, 'bytes');

// Save to database, localStorage, file, etc.
localStorage.setItem('conversation', serialized);

// Later: deserialize and continue the conversation
const restored: Context = JSON.parse(localStorage.getItem('conversation')!);
restored.messages.push({ role: 'user', content: 'Tell me more about its type system', timestamp: Date.now() });

// Continue with any model
const newModel = getModel('anthropic', 'claude-haiku-4-5');
const continuation = await client.complete(newModel, restored);
```

> **Note**: If the context contains images (encoded as base64 as shown in the Image Input section), those will also be serialized.

### Message and Model Schemas

TypeBox schemas for the data model are exported alongside the types: `MessageSchema` (and `UserMessageSchema`, `AssistantMessageSchema`, `ToolResultMessageSchema`), the content block schemas, `UsageSchema`, `StopReasonSchema`, `ProviderErrorSchema` (and `ProviderErrorKindSchema`), `AssistantMessageDiagnosticSchema`, `ActiveToolCallStateSchema`, and `ModelSchema`. Object schemas reject unknown fields. `AI_SCHEMA_VERSION` changes whenever any schema changes shape. The `@hansjm10/volt-ai/schemas` subpath exports the same schemas and loads only TypeBox, for workers and other contexts that should not load the whole package.

```typescript
import { MessageSchema } from '@hansjm10/volt-ai';
import { Value } from 'typebox/value';

const valid = restored.messages.every((message) => Value.Check(MessageSchema, message));
```

Messages are not modified after they are produced. `usage.cost` is derived from the token counts by `calculateCost(model, usage)`, which returns a new cost and records `priceVersion`, the `getPriceVersion(model.cost)` of the price table it used. A stored cost whose `priceVersion` differs from the model's current one was priced with other rates.

## Browser Usage

The library supports browser environments. Pass the API key in the request options or from your credential source:

```typescript check ai
import { getModel } from '@hansjm10/volt-ai';

// API key must be passed explicitly in browser
const model = getModel('anthropic', 'claude-haiku-4-5');

const response = await client.complete(model, {
  messages: [{ role: 'user', content: 'Hello!', timestamp: Date.now() }]
}, {
  apiKey: 'your-api-key'
});
```

> **Security Warning**: Exposing API keys in frontend code is dangerous. Anyone can extract and abuse your keys. Only use this approach for internal tools or demos. For production applications, use a backend proxy that keeps your API keys secure.

### Browser Compatibility Notes

- Amazon Bedrock (`bedrock-converse-stream`) is not supported in browser environments.
- OAuth login flows are not supported in browser environments. Use the `@hansjm10/volt-ai/oauth` entry point in Node.js.
- In browser builds, Bedrock can still appear in model lists. Calls to Bedrock models fail at runtime.
- Use a server-side proxy or backend service if you need Bedrock or OAuth-based auth from a web app.

### API Keys

The library reads no API key environment variables. A request uses the `apiKey` in its options, or the key the client's [credential source](#clients-and-credentials) resolves:

```typescript check ai_context
import { getModel } from '@hansjm10/volt-ai';

const model = getModel('openai', 'gpt-4o-mini');
const response = await client.complete(model, context, {
  apiKey: 'sk-...'
});
```

Providers still read their own non-secret configuration from the environment in Node.js, such as `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME` (plus optional `AZURE_OPENAI_API_VERSION` and `AZURE_OPENAI_DEPLOYMENT_NAME_MAP`), `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_GATEWAY_ID`, Vertex AI's `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, and the AWS credential chain for Bedrock. Volt's coding agent maps provider environment variables such as `OPENAI_API_KEY` to API keys in its own credential source.

### Provider-Scoped Environment Overrides

Pass `env` in stream options to scope provider configuration to a request. Values in `env` are used before process environment variables for provider configuration such as Cloudflare account IDs, Azure OpenAI settings, Vertex project/location, Bedrock settings, and `HTTP_PROXY`/`HTTPS_PROXY`. The library reads no Volt-specific environment variables; Volt settings such as prompt cache retention are request options (`cacheRetention`).

```typescript check ai_context
import { getModel } from '@hansjm10/volt-ai';

const model = getModel('cloudflare-ai-gateway', 'gpt-4o-mini');

const response = await client.complete(model, context, {
  apiKey: '...',
  env: {
    CLOUDFLARE_ACCOUNT_ID: 'account-id',
    CLOUDFLARE_GATEWAY_ID: 'gateway-id'
  }
});
```

Use this when one process needs different provider settings per request, or when ambient environment variables should not leak into a provider call.

## OAuth Providers

Several providers require OAuth authentication instead of static API keys:

- **Anthropic** (Claude Pro/Max subscription)
- **OpenAI Codex** (ChatGPT Plus/Pro subscription, access to GPT-5.x Codex models)
- **GitHub Copilot** (Copilot subscription)

For paid Cloud Code Assist subscriptions, set `GOOGLE_CLOUD_PROJECT` or `GOOGLE_CLOUD_PROJECT_ID` to your project ID.

### Vertex AI

Vertex AI models support either a Google Cloud API key or Application Default Credentials (ADC):

- **API key**: Pass `apiKey` in the call options or resolve it from your credential source.
- **Local development (ADC)**: Run `gcloud auth application-default login`
- **CI/Production (ADC)**: Set `GOOGLE_APPLICATION_CREDENTIALS` to point to a service account JSON key file

When using ADC, also set `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION`. You can also pass `project`/`location` in the call options. With an API key, `project` and `location` are not required.

Example:

```bash
# Local (uses your user credentials)
gcloud auth application-default login
export GOOGLE_CLOUD_PROJECT="my-project"
export GOOGLE_CLOUD_LOCATION="us-central1"

# CI/Production (service account key file)
export GOOGLE_APPLICATION_CREDENTIALS="/path/to/service-account.json"
```

```typescript check ai
import { getModel } from '@hansjm10/volt-ai';

(async () => {
  const model = getModel('google-vertex', 'gemini-3.5-flash');
  const response = await client.complete(model, {
    messages: [{ role: 'user', content: 'Hello from Vertex AI', timestamp: Date.now() }]
  }, {
    apiKey: process.env.GOOGLE_CLOUD_API_KEY,
  });

  for (const block of response.content) {
    if (block.type === 'text') console.log(block.text);
  }
})().catch(console.error);
```

Official docs: [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials)

### Programmatic OAuth

The library provides login and token refresh functions via the `@hansjm10/volt-ai/oauth` entry point. Credential storage is the caller's responsibility.

```typescript check
import {
  // OAuth implementations: login, refreshToken, getApiKey, and optional fetchSubscriptionUsage
  anthropicOAuthProvider,
  githubCopilotOAuthProvider,
  openaiCodexOAuthProvider,
  builtInOAuthProviders, // all of the above, for createAiClient({ oauthProviders })

  // Login functions (return credentials, do not store)
  loginAnthropic,
  loginOpenAICodex,
  loginGitHubCopilot,

  // Types
  type OAuthCredentials,
  type OAuthProviderInterface,
} from '@hansjm10/volt-ai/oauth';
```

Logins that use a local callback server (Anthropic, OpenAI Codex browser login) listen on `127.0.0.1` by default. Pass `callbackHost` in the login options or `OAuthLoginCallbacks` to listen elsewhere, for example `0.0.0.0` inside a container.

### Login Flow Example

```typescript
import { loginGitHubCopilot } from '@hansjm10/volt-ai/oauth';
import { writeFileSync } from 'fs';

const credentials = await loginGitHubCopilot({
  onDeviceCode: (info) => {
    console.log(`Open: ${info.verificationUri}`);
    console.log(`Enter code: ${info.userCode}`);
  },
  onPrompt: async (prompt) => {
    return await getUserInput(prompt.message);
  },
  onProgress: (message) => console.log(message)
});

// Store credentials yourself
const auth = { 'github-copilot': { type: 'oauth', ...credentials } };
writeFileSync('auth.json', JSON.stringify(auth, null, 2));
```

### Using OAuth Tokens

Refresh expired credentials with the provider's `refreshToken()`, persist them, and convert them to an API key with `getApiKey()`. A credential source can do this per request:

```typescript check
import { builtInProviders, createAiClient, getModel } from '@hansjm10/volt-ai';
import { githubCopilotOAuthProvider } from '@hansjm10/volt-ai/oauth';
import { readFileSync, writeFileSync } from 'fs';

const client = createAiClient({
  providers: builtInProviders(),
  credentials: {
    async resolve({ model }) {
      if (model.provider !== 'github-copilot') return undefined;
      const auth = JSON.parse(readFileSync('auth.json', 'utf-8'));
      let credentials = auth['github-copilot'];
      if (!credentials) throw new Error('Not logged in');
      if (Date.now() >= credentials.expires) {
        credentials = await githubCopilotOAuthProvider.refreshToken(credentials);
        auth['github-copilot'] = { type: 'oauth', ...credentials };
        writeFileSync('auth.json', JSON.stringify(auth, null, 2));
      }
      return { apiKey: githubCopilotOAuthProvider.getApiKey(credentials) };
    },
  },
});

const model = getModel('github-copilot', 'gpt-5.6-sol');
const response = await client.complete(model, {
  messages: [{ role: 'user', content: 'Hello!', timestamp: Date.now() }]
});
```

### Subscription Usage

OAuth providers can optionally expose normalized subscription quota usage through `fetchSubscriptionUsage`. Anthropic Claude and OpenAI ChatGPT/Codex implement this capability; GitHub Copilot does not currently expose it.

```typescript
import { anthropicOAuthProvider } from '@hansjm10/volt-ai/oauth';

const provider = anthropicOAuthProvider;
if (!provider.fetchSubscriptionUsage) {
  throw new Error('Subscription usage is not supported');
}

const result = await provider.fetchSubscriptionUsage(credentials, {
  signal: AbortSignal.timeout(10_000),
});

if (result.status === 'success') {
  for (const limit of result.snapshot.limits) {
    const remainingPercent = Math.max(0, 100 - limit.usedPercent);
    console.log(limit.label, remainingPercent, limit.resetsAt);
  }
} else {
  console.error(result.error.code, result.error.message);
}
```

The result contains only provider-neutral quota fields. `fetchedAt` and `resetsAt` are epoch milliseconds, and `usedPercent` is clamped to 0–100. Provider payloads, account identity, credits, and provider-specific spend controls are not returned. This method does not store or refresh credentials; callers must use current OAuth credentials and persist refreshed credentials separately.

### Provider Notes

**OpenAI Codex**: Requires a ChatGPT Plus or Pro subscription. Provides access to GPT-5.x Codex models with extended context windows and reasoning capabilities. The library automatically handles session-based prompt caching when `sessionId` is provided in stream options. You can set `transport` in stream options to `"sse"`, `"websocket"`, or `"auto"` for Codex Responses transport selection. When using WebSocket with a `sessionId`, connections are reused per session and expire after 5 minutes of inactivity. Responses record the `transport`, `continuationReason` and, for WebSocket, `connectionReused` of each request as `codex_request` diagnostics; set `requestDiagnostics: true` in stream options to add redacted request fingerprints.

**Azure OpenAI (Responses)**: Uses the Responses API only. Pass the Azure API key as `apiKey` and set either `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`. `AZURE_OPENAI_BASE_URL` supports both `https://<resource>.openai.azure.com` and `https://<resource>.cognitiveservices.azure.com`; root endpoints are normalized to `.../openai/v1` automatically. Use `AZURE_OPENAI_API_VERSION` (defaults to `v1`) to override the API version if needed. Deployment names are treated as model IDs by default, override with `azureDeploymentName` or `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` using comma-separated `model-id=deployment` pairs (for example `gpt-4o-mini=my-deployment,gpt-4o=prod`). Legacy deployment-based URLs are intentionally unsupported.

**GitHub Copilot**: If you get "The requested model is not supported" error, enable the model manually in VS Code: open Copilot Chat, click the model selector, select the model (warning icon), and click "Enable".

## Development

### Adding a New Provider

Adding a new LLM provider requires changes across multiple files. This checklist covers all necessary steps:

#### 1. Core Types (`src/types.ts`)

- Add the API identifier to `KnownApi` (for example `"bedrock-converse-stream"`)
- Create an options interface extending `StreamOptions` (for example `BedrockOptions`)
- Add the provider name to `KnownProvider` (for example `"amazon-bedrock"`)

#### 2. Provider Implementation (`src/providers/`)

Create a new provider file (for example `amazon-bedrock.ts`) that exports:

- `stream<Provider>()`, built with `createProviderStream()` from a `StreamProvider` definition
- `streamSimple<Provider>()` for `SimpleStreamOptions` mapping
- Provider-specific options interface
- Message conversion functions to transform `Context` to provider format
- Tool conversion if the provider supports tools

The `StreamProvider` definition supplies only request building and fragment parsing:

- `buildRequest()` builds the wire payload and a `send()` that performs one attempt
- `parse()` turns the accepted response into fragments and reports the raw stop reason and usage
- `mapStopReason()`, `mapUsage()`, and optionally `mapError()` map provider stop reasons, usage, and failures

The shared runner owns the event stream and normalizer lifecycle, the `onPayload` and `onResponse` hooks, abort mapping, and the retry policy. Only a failed `send` retries, when its error is retryable, up to `maxRetries` (default 0); each retry waits the server-requested delay or 1s doubling per attempt, and a requested delay above `maxRetryDelayMs` fails immediately.

#### 3. Built-in Provider List (`src/providers/register-builtins.ts`)

- Add the API to the list `builtInProviders()` returns
- Add a package subpath export in `package.json` for the provider module (`./dist/providers/<provider>.js`)
- Add lazy loader wrappers in `src/providers/register-builtins.ts`, do not statically import provider implementation modules there
- Add any root-level `export type` re-exports in `src/index.ts` that should remain available from `@hansjm10/volt-ai`
- Read the API key from `options.apiKey`; providers never look up API keys in the environment

#### 4. Model Generation (`scripts/generate-models.ts`, `scripts/generate-image-models.ts`)

- Add logic to fetch and parse models from the provider's source (e.g., models.dev API)
- Map chat/tool-capable provider model data to the standardized `Model` interface via `scripts/generate-models.ts`
- Map image-generation provider model data to the standardized `ImagesModel` interface via `scripts/generate-image-models.ts`
- Handle provider-specific quirks (pricing format, capability flags, model ID transformations)

#### 5. Tests (`test/`)

Create or update test files to cover the new provider:

- `stream.test.ts` - Basic streaming and tool use
- `tokens.test.ts` - Token usage reporting
- `abort.test.ts` - Request cancellation
- `empty.test.ts` - Empty message handling
- `context-overflow.test.ts` - Context limit errors
- `image-limits.test.ts` - Image support (if applicable)
- `unicode-surrogate.test.ts` - Unicode handling
- `tool-call-without-result.test.ts` - Orphaned tool calls
- `image-tool-result.test.ts` - Images in tool results
- `total-tokens.test.ts` - Token counting accuracy
- `cross-provider-handoff.test.ts` - Cross-provider context replay

For `cross-provider-handoff.test.ts`, add at least one provider/model pair. If the provider exposes multiple model families (for example GPT and Claude), add at least one pair per family.

For providers with non-standard auth (AWS, Google Vertex), create a utility like `bedrock-utils.ts` with credential detection helpers.

#### 6. Coding Agent Integration (`../coding-agent/`)

Update `src/core/model-resolver.ts`:

- Add a default model ID for the provider in `DEFAULT_MODELS`

Update `src/core/env-api-keys.ts`:

- Add the provider's API key environment variable

Update `src/cli/args.ts`:

- Add environment variable documentation in the help text

Update `README.md`:

- Add the provider to the providers section with setup instructions

#### 7. Documentation

Update `packages/ai/README.md`:

- Add to the Supported Providers table
- Document any provider-specific options or authentication requirements

#### 8. Changelog

Add a changeset fragment in `.changeset/` at the repository root (see `.changeset/README.md`):

```markdown
---
"@hansjm10/volt-ai": patch
---

feature(providers): Added support for [Provider Name] provider. ([#PR](link) by [@author](link))
```

## License

MIT
