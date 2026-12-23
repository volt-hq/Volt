---
"@hansjm10/volt-agent-core": minor
---

breaking(agent): The `nextAction` and `requestBoundary` hooks of a conversation policy now receive messages shared with the conversation. ([#1464](https://github.com/volt-hq/Volt/issues/1464))

Before, each hook was handed copies. A hook that edits the messages of its context, or keeps them for later, must copy them first, for example with `structuredClone`.
