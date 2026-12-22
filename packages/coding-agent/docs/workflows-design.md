# Workflows

- Status: Proposal. Nothing here is implemented.
- Date: 2026-12-22
- Audience: Volt maintainers, volt-app maintainers, and authors of workflow programs.
- Scope: How a long-running program on the host shows its state and takes actions in Volt's clients, first the iOS app, without belonging to a conversation.
- Decision: A workflow is a program that connects to the daemon and offers pages of [`UiNode`](ui-nodes.md) data and typed actions for one registered workspace. The daemon relays them and checks every action. Clients know nothing of any particular workflow. Delivery is six steps, of which only step 0 is tied to an app build.

## 1. Objective

Some work around a repository is not a conversation. Volt Boards takes issues to merged pull requests over days, with many agents, and needs its maintainer a few times a day. A release walks through a dozen steps over hours, and stops at the ones a person decides. Both should be seen and steered from the phone, and neither should need code of its own in the app.

The measure of the design: **no client contains a word that belongs to one workflow**, such as issue, run or release. Section 7 checks it against two workflows that have little in common.

### Non-goals

- Code, HTML or web views from a workflow in a client. A client draws data.
- A scheduler, a queue or storage for workflows. A workflow keeps its own state.
- Streaming logs, large diffs and charts. A page links to where they are.
- A sandbox. A workflow is a program the user runs, with the user's rights.

## 2. What exists

| Need | Today | Gap |
| --- | --- | --- |
| Describe a screen as data | 14 `UiNode` types, drawn by the TUI, the app and the HTML export. The app draws all of them, with forms, actions and confirmation (`VoltUIContent.swift`). | No list whose rows open something. |
| Show it | An extension's panel (`ctx.ui.setPanel`), at most 32 KB, beside **its conversation**. | Nothing outside a conversation. |
| Take an action | `volt.registerIntent()` with an input schema, `remote: true` to let a phone use it. | Bound to a conversation too. |
| Reach a workspace without a conversation | Workspace streams, which serve queries and intents by purpose. | No purpose for this. |
| Tell a phone that is not connected | Push for a finished conversation, a ready plan, finished work and a host notice. | No kind for "something waits for you". |
| Run for days | An extension lives as long as its conversation. The daemon stops idle ones. | No home for a program that outlives them. |

[Remote-friendly extensions](extension-remote-ux-design.md) covered what an extension shows in a conversation, and the [architecture rewrite](architecture-rewrite-design.md) (section 8) replaced it. This proposal starts where both end.

## 3. The model

A **workflow** has an id, a label and an icon, and belongs to one registered workspace. It offers four things:

| Part | What it is |
| --- | --- |
| **Summary** | One line of styled text: how it stands. |
| **Attention** | What waits for a person: a list of ids, each with the page that says more. Its length is the badge. |
| **Pages** | A title and `UiNode` data, by page id. `home` is the first. A row or an action can open another. |
| **Actions** | Named operations with an input schema, a label, whether a paired device may use it, and a confirmation where one is needed. |

The summary and the attention are pushed by the workflow. Pages are asked for when somebody looks. The daemon therefore keeps no page, and a page is never older than the moment it was opened or refreshed.

A sketch of the API, which is not final:

```ts
const volt = await connectWorkflow({
  id: "volt-boards",
  label: "Volt Boards",
  icon: "checklist",
  workspace: "/path/to/Volt",
  actions: {
    start: { label: "Start", input: Type.Object({ issue: Type.Integer() }), remote: true },
    cancel: { label: "Cancel", input: Type.Object({ run: Type.String() }), remote: true, confirm: "Its pull request stays open." },
    autoMerge: { label: "Auto-merge", input: Type.Object({ on: Type.Boolean() }) }, // only on this computer
  },
  page: async (id) => ({ title: "Volt Boards", nodes: [] }),
  act: async (action, input) => ({ said: "#1500 starts." }),
});

volt.publish({
  summary: "2 running",
  attention: [{ id: "approve-1505", page: "run/1452" }],
  changed: ["home", "run/1452"],
});
```

## 4. Host

### 4.1 The connection

The program connects to the daemon's control socket in a new role, `workflow`, with the same proof of the per-start token as the other local clients. It is a program of its own and not a worker, so a daemon restart does not end it: it connects again and publishes again. While it is away, clients show its last summary with "not connected", and its actions are refused as `workflow_offline`. The daemon keeps the last summary in memory only.

The role carries its own API version, apart from the control protocol's and from Volt's. A TUI has to match the daemon's Volt version because the two share workers. A workflow runs none of the daemon's code, and an update of Volt must not break it.

A connected workflow counts as a connected local client, so the daemon does not exit for being idle.

### 4.2 Enabling one

The first connection of an unknown id is refused as `workflow_not_enabled`. The user enables it in a terminal, for one workspace:

```
volt workflow enable volt-boards --workspace Volt
volt workflow list
```

This is not a boundary against local programs: one that runs as the user can already do what the user can. It keeps a program from appearing on a phone that nobody meant to put there.

### 4.3 What crosses

| From | Message | |
| --- | --- | --- |
| Workflow | `publish` | Summary, attention, and the pages that changed |
| Daemon | `page` | Asks for a page by id |
| Daemon | `act` | An action, its input, the intent id, and whether a phone or a local client sent it |

The daemon normalizes page data as it does extension UI: control characters are removed, sizes are bounded, and an action a page may not bind is taken out. A workflow's page may bind only its own actions.

| Bound | |
| --- | --- |
| Workflows of a workspace | 16 |
| A page | 64 KB |
| A summary | 1 KB |
| Attention | 100 ids |
| Answer to `page` or `act` | 10 and 30 seconds |

For scale: the board's list with 9 rows is 3 KB, and its 9 details are 6 to 22 KB each, 118 KB together. Sending pages one at a time matters more than patching them.

## 5. Clients

### 5.1 The workspace stream

A new purpose, `workspaceManagement: workflows`, on hosts that advertise `workflows.v1`:

| | Name | Needs |
| --- | --- | --- |
| Query | `workflows` | `conversation.observe.v1` |
| Query | `workflow_page{workflow, page}` | `conversation.observe.v1` |
| Intent | `workflow_action{workflow, action, input}` | `workflows.control.v1` |

News arrives as `changed{catalog: "workflows"}`, at most once every two seconds, and the client asks again for what it shows. That needs no subscription on a stream without a conversation, and no patches. Both can be added if measurements call for them.

### 5.2 One new node

`rows` is a list whose items open something:

```json
{
  "type": "rows",
  "key": "needs-you",
  "title": "Needs you",
  "items": [
    {
      "key": "1452",
      "title": "Shortened MCP descriptions can show a paired phone part of a host path",
      "detail": "PR 1505",
      "badges": [{ "label": "approve it", "token": "warning" }],
      "open": { "page": "run/1452" }
    },
    { "key": "pr", "title": "Pull request 1505", "open": { "url": "https://github.com/volt-hq/Volt/pull/1505" } }
  ]
}
```

`open` names a page of the same workflow, or an `https` address that the client opens in the browser and whose host it shows. Outside a workflow, `open.page` is removed.

Everything else a page needs is there: `card`, `keyValue`, `progress` with steps, `form`, `actions`, `markdown`.

### 5.3 In the app

A workspace lists its workflows, each with icon, label, summary and badge. A workflow opens at `home`, and a row pushes the next page. An action shows its confirmation, then what the workflow said. What waits for the user in any workflow is also counted where the app already says what needs them. The matching volt-app issue decides where that is.

The TUI (`/workflows`) and other local clients can draw the same pages later.

### 5.4 Push

One new kind, `workflow_attention`. A push is sent when an attention id is new to a device, once for each id, and at most one for a workflow every five minutes. The host writes the text, as it does today: titles of issues and pull requests never reach a lock screen.

> **Volt Boards needs you**
> 2 things are waiting in Volt.

The notification names the workspace and the workflow, and opens its `home` page, or the page of the id when there is one.

## 6. Actions and trust

An action from a phone can end in a merge or a release. It passes these, in order:

1. **The device holds `workflows.control.v1`.** `coding` and `full` include it, for the reason `coding` holds `code_host.write.v1`: its agents run commands on the host, so the device could already do this through one. `review` and `chat` do not. A device paired earlier keeps the grant it has until its access is set again.
2. **The workflow marked the action `remote: true`.** Unset, it is for local clients, and is not in what a phone is sent.
3. **The input matches the schema.** The daemon checks it before the workflow sees it.
4. **The user confirmed it,** where the action asks for that.
5. **The workflow still agrees.** A page may have been open for an hour. An action names what it is about, and the workflow checks that against how things stand now.

**Once and no more.** The daemon forwards an intent id once, and answers a repeat with the first answer. When the workflow goes away between receiving an action and answering it, the client is told `outcome_unknown` and refreshes. Nothing is sent again by itself.

**On record.** The daemon's audit log keeps each action with device, workspace, workflow, action name and outcome, and not its input.

**Text from strangers.** Pages hold issue titles and comments that anybody may write. They are data in every client: no markup runs, no remote image loads, and an address shows its host before it opens. A frame passes the stream's path redaction like every other. That rewrites paths inside the workspace only, so a workflow has to leave out paths outside it.

## 7. Does it fit?

| | Volt Boards | Release |
| --- | --- | --- |
| Lives | Days, many runs at once | Hours, one at a time |
| Truth is kept in | Its own folder of runs | GitHub, npm and tags |
| Summary | `2 running` | `v0.9.6: checking the candidate` |
| Attention | A pull request to approve, a question, a stopped run | A candidate that waits for approval, a failed step |
| `home` | `rows` by group: needs you, running, ready, merged | `progress` steps from prepare to publish, then `rows` of past releases |
| Other pages | One for a run: `card` for how it stands, `form` for its questions, `keyValue` for its cost | One for a step: what was checked, digests in `keyValue`, a row to the workflow run on GitHub |
| Remote actions | Start, resume, answer, follow-up | Prepare (`form`: patch or minor), build the candidate |
| Local only | Auto-merge and auto-start | Approve: it creates a permanent tag and publishes to npm |

Neither needs anything of its own in the protocol or a client. Two things it leaves out show up here:

- **Screenshots.** The board keeps some as evidence. Images do not reach phones in presentations today, and pages keep to that. The page says how many there are.
- **Approving a pull request.** That stays on GitHub, where the approval counts. The page links to it.

A nightly bug scanner is a third check on paper: `rows` of findings, a page for each, and the actions file and dismiss.

## 8. Delivery

| Step | Volt | volt-app |
| --- | --- | --- |
| 0. Reserve the names | `workflows.control.v1`, the push kind, the stream purpose and `rows` in the contract | Adopt the contract, draw `rows` |
| 1. Look | The role, `volt workflow enable`, the stream, both queries. A small example workflow, tested end to end | List and pages, without actions |
| 2. The board | An adapter from the board's view to pages, in `volt-boards` | None |
| 3. Act | `workflow_action`, grants, audit | Actions, forms, confirmation, `outcome_unknown` |
| 4. Attention | Push, and the push relay function's deploy | Badge, opening a notification |
| 5. Elsewhere | `/workflows` in the TUI | None |

**Step 0 is the only one tied to an app build.** Capabilities, push kinds and stream purposes are closed lists in the contract, and protocol 1 does not add to those once a build has shipped. No build is in review now, so they can still change in place. The launch does not wait for the rest.

**Later: installed workflows.** An extension package could name a workflow program in its manifest, and the daemon would start it, start it again after a crash, and stop it when it is disabled. The program would connect and publish as above, so no client changes. This waits until one workflow has run for a while as a program of its own.

## 9. To decide

| Question | Proposed |
| --- | --- |
| Does the `coding` preset include `workflows.control.v1`? | Yes, as in section 6. The alternative is `full` only, and granting it to a device by hand. |
| May a phone turn Auto-merge on? | No. It changes what happens without anybody looking. |
| Is the word "workflow"? | Yes. "Board" is one of them, and "app" and "extension" are taken. |
| Does step 0 go into the next app build? | Yes, if that build is not held up for it. |
