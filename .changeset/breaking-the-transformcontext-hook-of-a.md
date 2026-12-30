---
"@hansjm10/volt-agent-core": minor
---

breaking(agent): The `transformContext` hook of a conversation policy now receives messages shared with the conversation. ([#1597](https://github.com/volt-hq/Volt/issues/1597))

Before, the hook was handed copies. The same holds for the `transformContext` option of `buildContext`. A hook must copy the messages before it changes them, for example with `structuredClone`.
