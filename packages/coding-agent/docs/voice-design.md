# First-class voice for Volt conversations

**Status: proposal for [#1892](https://github.com/volt-hq/Volt/issues/1892).**
Development design, not a shipped feature or a wire contract. Command names,
protocol names and performance targets below are proposals.

A developer reading a diff says “Check where Volt protocol defines UI node and
run npm run check.” The composer shows a draft with `volt-protocol` and
`UiNode`. The developer corrects one word and presses Enter. Volt runs the
request with the conversation's selected model, mode and tools. The terminal
shows the full result. With speech output enabled, the developer hears:

> UiNode is defined in the protocol package. The checks passed.

If the agent asks a question, the developer can select “Option two” while
still looking at the diff. If they move to their phone, the pending question
is there. They don't have to keep the computer's microphone open to answer it.

## Decisions for review

1. **Voice belongs to a conversation, not to a second agent.** Add voice
   controls and transient state to the Volt protocol. Use the same input,
   question, approval and cancellation paths as the keyboard.
2. **The device owns the microphone and speaker.** The worker owns the voice
   session. The daemon supervises a shared local recognition process. A
   conversation can outlive its clients; permission to record cannot.
3. **Local, editable dictation comes first.** Voice is off by default.
   Download models only on request. Cloud speech, spoken replies and hands-free
   submission are independent choices, not consequences of signing in.
4. **Speak the outcome, not the transcript.** Keep a single canonical answer.
   A short spoken rendering can be interrupted without cancelling the task.

The first deliverable is desktop dictation into an editable prompt. No new
model input type, recording archive, always-on wake word, speaker identity,
voice-only authorization, or change to print, JSON, RPC or SDK defaults.

### What to keep from the earlier prototype

The [daemon voice prototype](https://github.com/volt-hq/Volt/blob/4d493974607356a8201a81c0f1b10957191bb592/packages/coding-agent/docs/daemon-voice-design.md)
is on a separate branch, not the baseline for this proposal. Reuse its
per-conversation ownership, separate media stream, playback cancellation,
literal prompt handling and fake-provider tests where they still fit. Its
Codex Live experiment is evidence for one subscription path, not evidence
that arbitrary `/login` credentials authorize a public audio API.

The main differences are deliberate: start with local speech-to-text (STT),
not a billed call; make a final transcript a draft, not automatic admission;
and synthesize a short, authorized summary instead of forwarding every
assistant text block. Do not merge the prototype wholesale or maintain two
voice protocols.

## Ownership and data flow

```text
 Desktop TUI + device helper                       iPhone (later)
 mic, speaker, device permission, editor, meter     native audio and UI
              |                                          |
              | control + private media                  | Iroh
              +---------------------+--------------------+
                                    |
                                  voltd
                          admission, relay, limits
                              /             \
                conversation worker  <---->  local STT process
                one voice session per         shared model weights,
                top-level conversation        isolated utterances
                     |            |
             existing Volt turn   optional speech adapters in volt-ai
```

- **Device.** A deliberate local action starts capture. On desktop, a
  client-owned helper uses the user's audio session, not the environment of a
  login service. The phone uses its own OS permissions and audio route. A
  remote attach cannot open the host microphone or change the output device.
  A terminal on a headless SSH host does not imply access to the laptop's mic.
- **Daemon.** Authorize and relay the two streams to the hosting worker.
  Start the recognition process on demand and release it after an idle
  timeout. It has no conversation lock, provider credentials, extensions or
  tools. Keep native failures out of the daemon and worker processes. Process
  separation limits crashes; it is not a security sandbox.
- **Conversation worker.** Each [hosted conversation](../src/core/host/hosted-conversation.ts)
  owns its voice session, input target, pending question, vocabulary and
  playback queue. A [worker can host several conversations](daemon.md#shared-workers):
  never key these by worker or workspace alone. Subagents cannot listen or
  speak independently.
- **Recognition process.** Reuse read-only weights across requests, not
  decoder state, vocabulary, audio buffers or transcripts. Begin with one
  active local decoder per daemon; report busy rather than queue live audio
  behind another conversation. Measure contention before increasing that cap.

Use the same pinned native package in two roles: device I/O in the client
helper and inference in the daemon child. Re-execute Volt from its own
installation in each role. Give each only the private pipes, environment and
assets it needs. Device I/O must not be a load-time prerequisite for running
inference on a host with no audio service.

### One owner at a time

On start, the worker grants one attached client temporary ownership (a
**lease**) and assigns a fresh voice session number (an **epoch**). Bind it to
the authenticated attachment, worker, workspace and conversation generation,
active branch and, for a phone, current device grant. A second start reports
busy. Another terminal may observe activity without receiving drafts or audio.

| Event | Voice behavior | Conversation behavior |
| --- | --- | --- |
| Another client attaches or leaves | No change to the owner | Ordinary attach/detach |
| Owner mutes | Release the mic, discard unfinished speech and cancel any send timer | Keep submitted work and editable text |
| Owner stops, disconnects or changes sessions | Invalidate the lease, close devices and provider calls, discard buffered media | Existing work and retention rules apply |
| Device changes, permission is lost, helper dies or provider fails | Stop visibly; no automatic reopen, retry on another provider or dispatch of a partial | Text remains usable |
| Branch changes, worker restarts or authority is lost | Invalidate before cleanup; ignore late input, audio and callbacks | Existing branch, shutdown and revocation rules win |

Handoff is between utterances. Stop on the old device, then explicitly start
on the new one. The new owner sees only authorized history and pending host
requests, never the old device's unfinished dictation. A reconnect does not
restart recording or replay speech. The device stops capture on control loss
or parent-pipe EOF even if the worker cannot acknowledge a stop.

## From speech to a turn

### Controls and composer

`/voice` shows availability, model, input/output routes, who is listening and
what would leave the device. `/voice on` starts a session and captures one
utterance. Finishing the utterance releases the mic but leaves the session
available for spoken replies and another press. `/voice live` instead keeps
listening between utterances. `/voice mute` releases the mic until explicit
unmute; `/voice off` cancels capture and playback and ends the session. Show
the mic state even in a question panel. Hide it when off.

```text
  Check where volt-protocol defines UiNode and run npm run check
  ~/Volt (main)                    [mic ⡇⣿⢸] [phone 1] BUILD
```

Register `app.voice.toggle` (candidate `ctrl+space`), `app.voice.pushToTalk`,
`app.voice.mute` and `app.voice.interrupt` through [keybindings](keybindings.md).
Use toggle by default. Offer hold-to-talk only when the terminal reports key
release reliably; a lost release must not leave an unbounded recording.

1. Record the editor revision, insertion point and focused target at capture
   start. Show changing hypotheses as muted text outside the editor buffer.
   A recognizer may replace “you eye” with `UiNode`; this is not append-only.
2. On key release, a second press or voice activity detection (VAD) end-of-speech,
   finish decoding. Only a complete, nonempty final can become a draft. A
   timeout, truncated stream or silence is not a final.
3. Insert once as one undoable edit. Preserve existing text, cursor, images
   and history. If the user edited or moved focus meanwhile, offer the result
   separately for insertion; never overwrite edits or fill a different field.
   Keep provisional text out of `editor_text` responses. Once inserted, a
   final is an ordinary draft visible to trusted extensions that read the editor.
4. Enter sends; the normal follow-up action still works. In live mode only,
   offer explicit auto-send for an otherwise empty composer, with a visible
   one-second grace period after the final. Typing, fresh speech, a dialog,
   focus or mode change, mute, disconnect or cancellation stops the timer.
   Keep the draft for review; never send it later on a timer restart.

Live listening and auto-send are distinct. Before enabling auto-send, explain
that anyone audible can prompt the agent with the conversation's existing
tool access. A paired phone in a TUI-opened conversation can use that
conversation's full local tool set. Neither VAD nor a transcript authenticates
a speaker. Accept opt-in only through the device's own controls, not project
settings, extension UI or model output. This does not sandbox installed code.

### Admission and retries

The owner submits the **edited text**, not audio or provider events. Reuse
[`prompt` admission](../src/core/protocol/intents/conversation.ts) with the
usual steering or follow-up behavior if busy. Carry an explicit literal-input
marker for voice-originated text through admission and queued recovery. Skip
TUI `!`/`!!` handling and [host command and template expansion](../src/core/session/prompting.ts)
(`expandPromptTemplates: false`). Preserve normal input hooks, tool policy,
branch checks and receipts. A spoken `/build` is text, not a command.

Use one `intentId` per submission as the durable `clientMessageId`. Retrying
that submission uses the same ID and content. A repeated final for one
utterance must not insert or submit it twice; saying the same words again is
a new utterance. A provider delegation or a TTS transcript is never another
input source. If delivery is uncertain, use existing input recovery, not a
new prompt reconstructed from speech.

For auto-send, include the epoch and utterance ID with the prompt. The worker
rechecks ownership, target and branch immediately before admitting new input.
Stop invalidates pending automatic sends, not admitted work. A final draft kept by
the original editor after capture ends can still be sent manually as literal
text. No audio lease is required to submit ordinary reviewed text.

### Questions, commands and authority

Use the actual [host requests](rpc.md#host-requests), not the rendered text
of a `UiNode` or simulated keystrokes. Match only a final utterance against
the target that was focused when speech began. Never reinterpret a late
answer as a prompt or apply it to the next question.

| Context | Example | Effect |
| --- | --- | --- |
| `user_input` preference | “Option two” or a unique option label | Highlight the choice for this request and question ID. Confirm through the normal answer/review flow; the first valid response wins. |
| Ambiguous choice | “Use the other one” | Ask for a number or let the user type. No default selection. |
| Explicit voice controls | “Stop talking” | Interrupt playback only. |
| Mode selection | “Switch to Plan mode” | Offer the named `set_agent_mode` action, not a blind toggle. Require explicit UI confirmation to leave Plan. |
| Approval, plan execution, trust or destructive action | “Approve”, “run it”, “yes” | No voice authorization or auto-send. Require the existing authorized keypress or tap for the specific request or plan revision. |
| Login or secret entry | Any speech | Suspend capture and speech output; never transcribe into a secret field. |

Keep the command vocabulary small and host-defined. Enable those actions
only in an explicit control context; ordinary dictation never invokes a slash
command. While waiting for an approval, suspend automatic submission rather
than forwarding an unrecognized answer as steering. A spoken label on a
presentation can help pronunciation; it cannot define actions, change grants
or override an approval's trusted description. `request_user_input` grants no permissions.

## Protocol and media

Extend [protocol 1](../../protocol/README.md) at its [intent](../../protocol/src/intents.ts)
and [live value](../../protocol/src/live.ts) boundaries. These names describe
semantics, not a second wire format:

| Proposed surface | Delivery and lifetime |
| --- | --- |
| `voice_start`, `voice_stop`, `voice_mute`, `voice_interrupt` | Authorized intents. Start is branch-fenced and idempotent; subsequent controls name the current epoch. A late stop cannot close its replacement. |
| `voice` | Keyed live state: availability, safe failure reason, owner device class, mode, epoch, input (`idle`, `listening`, `transcribing`, `muted`) and output (`idle`, `speaking`). The existing agent phase is independent. |
| `voice_transcript` | Owner-only replacement text with epoch, utterance ID, increasing revision and partial/final flag. Discard stale revisions. A final ends revisions, not the conversation. |
| `voice_speech`, `voice_cue` | Owner-only, short-lived playback directives with source ID and playback epoch. Never replay on live reset or history load. |

Keep private items out of the shared live fold. Filter by attachment **before**
serialization, including initial snapshots, live resets and diagnostic taps.
A reset can restore current status, never trigger insertion, send or playback.
Render the meter locally from amplitude samples; at most send a coalesced
level for an opted-in shared display, not spectrum frames on every audio
callback. No PCM, encoded audio or provider payloads in JSONL or SQLite.

Use a separate authenticated binary stream for media. A short-lived single-use
offer from `voice_start` binds that stream to the owning control attachment,
lease and audio format. Consume it atomically. A phone needs an explicit
voice grant **in addition to** ordinary conversation access. Use a distinct
Iroh stream purpose on the same authorized connection; do not open a second
conversation stream or weaken duplicate-stream checks. Invalidate both media
directions on revocation and recheck the lease after asynchronous work.

Initial bounds to test: 20 ms of mono signed 16-bit PCM per frame (640 bytes
at 16 kHz), 200 ms of queued media per direction, 60 seconds per utterance
and 16 KiB of UTF-8 per hypothesis. Validate lengths, sequence and epoch
before use. Abort a damaged or over-limit utterance visibly, never submit a
truncated command. Bound private IPC, socket and inference queues separately;
a slow voice device must not delay commits or aborts. Measure mobile jitter
and bandwidth before choosing a remote codec.

Change TypeBox schemas, contract artifact, folds and client fixtures together
when implementing. Follow the [iOS compatibility policy](../../../AGENTS.md#ios-app-compatibility)
then in force, including the `volt-app` follow-up. The pinned app decoder is
strict; optional fields are not automatically safe. This proposal changes no
contract, app baseline or pairing grant.

## Speech engines and privacy

**Local input.** Start with quantized English `base.en` in
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) and Silero VAD. Compare
`small.en` and Moonshine on the same recorded coding prompts before choosing
a default. Measure how often partials change, not just final word error rate.
Push-to-talk must also work without continuous VAD. Don't imply English-only
weights support other languages.

Build a bounded, per-utterance vocabulary from already available, permitted
context: package names, recently changed basenames, cached symbols and command
names from loaded project instructions. Don't start an LSP, scan the whole
repository or load new context files to dictate. Prefer a unique match;
leave ambiguous identifiers editable. Hints are data, never instructions.
Keep them local and discard them on workspace or owner change.

**Optional cloud speech.** Give `@hansjm10/volt-ai` separate transcription
and synthesis adapters, independent of `/model`. Prefer transcription-only
streaming: the provider must not answer, invoke tools or run a second agent.
Resolve credentials in the worker through Volt's [provider machinery](providers.md).
Check each adapter's authentication and entitlement independently. Never
substitute API billing for a subscription or cloud for a failed local engine.
Show the destination and possible cost before sending audio or summary text;
close idle calls and account for speech usage separately from model tokens.

**Retention.** In local mode the speech pipeline sends nothing to a speech
provider. Phone audio still travels to the paired host for local STT. Submitted
text follows the usual model and storage path. Keep audio, hypotheses,
vocabulary and synthesized samples in bounded memory, out of logs, exports,
diagnostics and prompt history. Cloud STT may receive audio even when the user
discards the draft; explain this before capture. Log timings, counts and safe
failure codes, not provider errors, device names or content.

### Spoken output and interruptions

For text-to-speech (TTS), send `voice_speech` text to an installed offline
voice on the owning device. If none is available, keep visual output; do not
silently use a network voice. With explicit cloud TTS, synthesize on the host
and return audio on the media stream instead. In either case the worker first
applies the listener's [authorized projection](security.md#remote-access-over-iroh-preview).
Only then derive one or two sentences and a blocking question from the
committed answer or current request. Prefer a short plain-language summary
from the same response. Otherwise use a factual status such as “The review
finished. Two findings are ready.” Never infer success from silence or read
code, diffs, raw tool results, reasoning, credentials or arbitrary extension
text aloud. No second model call just to summarize.

Use committed entry IDs and request IDs to deduplicate. Wait for
`agent_settled` before announcing that the foreground run ended; background
work has its own completion. Keep at most one pending summary and one current
question. A resolved question leaves the queue immediately. Optional, quiet
cues can signal tool start, subagent completion or a pending decision;
coalesce bursts and suppress them during capture.

Start half duplex: pause capture during playback and allow a local interrupt
key. Enable speech barge-in only after verifying echo cancellation or an
isolated headset route. On speech onset, flush locally first, advance the
playback epoch, cancel synthesis where possible and reject late audio. An
explicit `abort` or `cancel_work` remains separate. Playback must never feed
a new prompt back into the microphone.

## Native packaging and first use

Use an exact `@hansjm10/volt-voice` wrapper with optional per-platform Rust
Node-API bindings (CPAL for audio). Follow `volt-iroh` for npm selection and
[workspace-fs](workspace-filesystem-design.md#native-loading-and-distribution)
for verified standalone sidecars. [PR #1881](https://github.com/volt-hq/Volt/pull/1881)
shows the combined pattern for `volt-image`; voice need not depend on it.

| Release | Requirement |
| --- | --- |
| npm | `npm install -g --ignore-scripts @hansjm10/volt-coding-agent` needs no compiler, Python, SoX or postinstall. Select only the matching prebuild. Missing optional dependencies disable voice, not Volt. |
| Standalone Node SEA | Stage only the matching `.node` beside the runtime. Extend the [build allowlist and smoke checks](../../../scripts/build-standalone.mjs), checksums, license inventory and release file-set tests. No lookup in the checkout, global npm tree or `PATH`. |
| Targets | Voice pilot: macOS arm64, Linux glibc x64/arm64 and Windows MSVC x64/arm64. Evaluate Linux musl separately for npm. Preserve the existing macOS x64 standalone release without requiring voice there. |

Standalone builds currently exclude Iroh. Desktop voice must work without
it; phone continuity requires an Iroh-capable host. Never load native speech
code, probe devices, start helpers or download weights at ordinary startup.

On first enable, show model language, size, source, license and cache location.
After confirmation, fetch pinned assets into a private per-user model cache,
verify size and digest before atomic publication, and reuse verified files.
Support pre-provisioning the same files offline. Missing or corrupt weights
in offline mode produce setup instructions, not a network request. This is
**offline after setup**, not an offline first install. Check model redistribution
terms separately from the engine and native dependencies.

## Rollout and evidence required

These are targets, not measurements. A failed test blocks that phase; it does
not justify changing the privacy, installation or submission defaults.

1. **Native feasibility, before freezing the wire format.** Test installed
   npm and extracted SEA artifacts outside the repo on all five pilot targets.
   Compare engine size, cold start, warm resident memory, CPU, exact symbol
   matches and p50/p95 latency on identical prompts. Initial warm p95 goals:
   first visible partial within 500 ms of speech onset, editable final within
   1 s of speech end including VAD. Record hardware and model hashes. Verify
   denied permissions, missing audio libraries and `--omit=optional` leave
   text startup intact. Test offline setup, corrupt and interrupted downloads,
   real capture on each OS and host inference without a sound device.
2. **Editable desktop input.** Run the real daemon/worker with fixture audio,
   a fake recognizer and the faux agent. Exercise revised partials, duplicate
   finals, two identical utterances, concurrent edits, stale branches, lost
   acknowledgements and owner disconnect. Require zero prompts before send,
   one durable admission per submission and no shell or slash expansion.
3. **Output and live mode.** Verify short summaries against successful,
   failed, retried and cancelled runs. Test mute, device loss, Bluetooth,
   interrupted playback and speaker echo on real devices. Target p95 local
   playback stop within 100 ms of detected interruption. No stale playback,
   false approval, feedback prompt or background recording after detach.
4. **Context and questions.** Compare identifier accuracy with and without
   local hints. Race a spoken answer with another client's response and a
   replacement question. Test Plan, approvals and secret dialogs explicitly.
5. **Cloud adapters.** With synthetic credentials and fake transports, prove
   opt-in boundaries, bounded cancellation, no automatic fallback, no second
   answer and no leaked context. Keep paid provider checks explicitly opt-in.
6. **Phone handoff.** Demonstrate desktop submission, phone attachment and
   answering the next question without opening the other mic. Exercise slow
   readers, competing starts, revocation, reconnect and app suspension. Verify
   the remote listener hears no more than its authorized view permits.

The first review should settle ownership, the editable-send default and the
pilot target matrix. Engine choice, supported OS audio backends and full-duplex
availability depend on the measurements above.
