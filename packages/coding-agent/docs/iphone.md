# Continue a coding session on your iPhone

You can leave a code review running on your computer and read the result on your iPhone. The terminal and phone both connect to the same conversation. The files, tools, and running processes stay on your computer, so keep it awake and online.

You need the Volt iOS companion app and the [npm installation of Volt](quickstart.md#install) with optional dependencies enabled. Phone hosting works on Apple silicon Macs and on x64 or arm64 Windows and Linux machines. Standalone executables and Intel Macs lack the phone transport.

## Pair once

1. Start `volt` in your project directory and [sign in](quickstart.md#authenticate) if needed. If the session is already open, use that terminal.
2. Run `/name checkout review` so you can find this conversation on the phone.
3. Open `/remote`. If the project isn't listed, choose **Register current directory**. For a Volt-managed worktree, use its parent workspace.
4. Start pairing for that workspace and scan the QR code with the companion app. Only pair a device you control. Treat the QR code like a password: a phone joining a terminal session can use that session's local tools.

For the equivalent shell commands and screenshots, see [phone setup in the quickstart](quickstart.md#continue-from-your-iphone).

## Pair a TestFlight build

Volt Pro purchases made in a TestFlight build work only with Volt's TestFlight relay. Select it on your computer before you pair:

1. Add `remote.relay` to `~/.volt/agent/settings.json`, beside the settings you have:

   ```json
   {
     "remote": { "relay": "testflight" }
   }
   ```

2. Run `volt daemon restart`. The daemon reads the setting only when it starts.
3. Open `/remote` and check that it shows **Relay environment: testflight**. Then [pair the phone](#pair-once).

A computer that already has relay credentials stays in the environment they belong to. `/remote` and `volt remote status` then show the steps to move it: keep `remote.relay` at `"testflight"`, run `volt remote credential revoke`, run `volt daemon restart`, and pair again. Your computer keeps its identity, paired devices and their access, workspaces, and conversations. A phone that used relay access must scan a new code.

To go back to the App Store app, set `remote.relay` to `"production"` and follow the same steps.

## Check the handoff before leaving

On your phone, select the workspace and open **checkout review** rather than starting a new conversation. Look for the last message you sent in the terminal. Try asking a follow-up from the phone:

```text
Which files did we decide to review first?
```

You should see the message and reply in both places. If you quit the terminal UI during a turn, choose **Leave running in background**. The default **Stop turn and quit** cancels that turn. Closing the phone app detaches the phone without cancelling the work.

Next time, select the saved computer in the app. Back at your desk, run `volt -r` in the same project directory to [resume the named session](sessions.md#resuming-and-deleting-sessions).

## If the phone cannot connect

- **The computer is missing or offline.** Check that it is awake. In the terminal, open `/remote` and check phone transport separately from **Relay access**. The [daemon troubleshooting guide](daemon.md#troubleshooting) covers transport errors.
- **The computer changed address.** Allow Local Network access for Volt on your phone and check that both devices share a private IPv4 subnet. A paired computer advertises a Volt service unless you turn off `remote.lanDiscovery` in [global settings](settings.md#remote-access-daemon). Guest networks may block multicast DNS or direct connections.
- **It works on Wi-Fi but not away from home.** Try switching the phone to cellular while you can still see the computer. Direct connections can work without Volt Pro. If a direct route is unavailable, check [relay access](daemon.md#manage-remote-access-from-the-tui) before pairing again. The Volt-managed relay requires Volt Pro.
- **The conversation is missing.** Check the workspace and project directory. In the original terminal, `/remote` shows the worker hosting the conversation and its attached clients.

To remove a phone you no longer use, revoke its access in `/remote`. See [remote access permissions](security.md#remote-access-over-iroh-preview) for what pairing allows.
