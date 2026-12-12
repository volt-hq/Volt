# Manage context in a long coding session

If you come back to a long conversation and see `cache expired`, your session is still there. The cache tells you whether the provider can reuse earlier input. The context meter tells you how much of the conversation fits in the model's next request.

## Decide what to do next

| What you see | What to do |
| --- | --- |
| The cache expired, but there is plenty of context left. | Continue normally. The next request may cost more because the provider has to process the input again. |
| The context window is nearly full and you want to keep working on the same task. | Let Volt compact automatically, or use `/compact` to tell it what matters. |
| You want to try a different approach from an earlier message. | Use [session branching](sessions.md#session-commands) instead of summarizing the current approach. |

## Tell Volt what to keep

Suppose you spent the morning tracking down a failing test. You know the cause, but the conversation is full of logs. Once the current turn finishes, try:

```text
/compact Keep the failing test name, the command that reproduces it, the two fixes we ruled out, and the next change to try.
```

Volt summarizes older messages and keeps recent work in context. Ask it to restate the next step before continuing. If an exact error message or line of code matters, point it back to the file or test output rather than relying on the summary alone.

## Set an earlier threshold for one model

Open `/settings`, go to **Agent**, and enable **Auto-compact**. Under **Compact at**, choose a token count for the current model. For example, on a model with a 500k context window, choose **350k** to request compaction around 350,000 tokens.

Volt checks at safe turn boundaries, so a large tool result can take you past that number. The normal context limit can also trigger compaction earlier. Choose **default** to remove the override. See [compaction settings](settings.md#compaction) and [how the trigger works](compaction.md#when-it-triggers).

## If you mostly take short breaks

Check [prompt cache settings](settings.md#prompt-cache) before lowering your compaction threshold. On supported models, Volt can send refresh requests while you work and for a limited time afterward. These requests cost tokens and appear in session totals. They keep cached input available without shortening the conversation.
