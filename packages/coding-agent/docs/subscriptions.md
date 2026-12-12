# Use a model subscription in Volt

If you already pay for a model subscription, you can sign in from the Volt CLI without creating an API key. Check the billing terms first: signing in with a subscription does not always mean the requests are included in your plan.

## Choose the account

| Account | What to check before sending a prompt |
| --- | --- |
| [ChatGPT Plus or Pro](providers.md#openai-codex) | Choose the Codex login and a model from that provider. An OpenAI API key uses a separate billing path. |
| [Claude Pro or Max](providers.md#claude-promax) | Anthropic bills third-party harness requests per token against **extra usage**, not the included Claude plan limits. |
| [GitHub Copilot](providers.md#github-copilot) | Use the GitHub account with Copilot access. For GitHub Enterprise Server, enter your organization's domain when prompted. |

## Sign in and select a model

1. After [installing Volt](quickstart.md#install), run `volt` in your project directory.
2. Type `/login`, select the subscription provider, and complete its sign-in prompts. If Volt asks you to paste an API key, check which provider you selected.
3. Run `/model` and select a model from the provider you just connected. Check the current model in the terminal footer before sending a request.
4. Try a small task in a project you trust:

```text
Read the README and tell me which command runs the tests. Don't run it.
```

## Check usage and switch accounts

For ChatGPT or Claude, run `/usage` to check the quota and reset information reported by stored subscription logins. It does not query API keys or Copilot. Use `/session` for this conversation's token counts and estimated cost. That estimate is not a charge on your account.

If you signed in but Volt is using the wrong credentials, first check the selected provider with `/model`. For a given provider, an explicit `--api-key` takes precedence over a saved login. See [credential resolution order](providers.md#resolution-order) for how Volt handles environment variables and saved credentials.

To switch accounts, run `/logout` for the provider, then `/login` again. If you want to use a key instead, follow [API key setup](providers.md#api-keys).
