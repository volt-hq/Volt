#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Check for --no-env flag
NO_ENV=false
ARGS=()
for arg in "$@"; do
  if [[ "$arg" == "--no-env" ]]; then
    NO_ENV=true
  else
    ARGS+=("$arg")
  fi
done

if [[ "$NO_ENV" == "true" ]]; then
  # Unset API keys (see packages/ai/src/env-api-keys.ts)
  unset ANTHROPIC_API_KEY
  unset ANTHROPIC_OAUTH_TOKEN
  unset OPENAI_API_KEY
  unset GEMINI_API_KEY
  unset GROQ_API_KEY
  unset CEREBRAS_API_KEY
  unset XAI_API_KEY
  unset OPENROUTER_API_KEY
  unset ZAI_API_KEY
  unset MISTRAL_API_KEY
  unset MINIMAX_API_KEY
  unset MINIMAX_CN_API_KEY
  unset AI_GATEWAY_API_KEY
  unset OPENCODE_API_KEY
  unset COPILOT_GITHUB_TOKEN
  unset GH_TOKEN
  unset GITHUB_TOKEN
  unset HF_TOKEN
  unset GOOGLE_APPLICATION_CREDENTIALS
  unset GOOGLE_CLOUD_PROJECT
  unset GCLOUD_PROJECT
  unset GOOGLE_CLOUD_LOCATION
  unset AWS_PROFILE
  unset AWS_ACCESS_KEY_ID
  unset AWS_SECRET_ACCESS_KEY
  unset AWS_SESSION_TOKEN
  unset AWS_REGION
  unset AWS_DEFAULT_REGION
  unset AWS_BEARER_TOKEN_BEDROCK
  unset AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
  unset AWS_CONTAINER_CREDENTIALS_FULL_URI
  unset AWS_WEB_IDENTITY_TOKEN_FILE
  unset AZURE_OPENAI_API_KEY
  unset AZURE_OPENAI_BASE_URL
  unset AZURE_OPENAI_RESOURCE_NAME
  echo "Running without API keys..."
fi

# Source-development reviews retain private model limitations and failed tool diagnostics.
if [[ -z "${VOLT_REVIEW_PRIVATE_DIAGNOSTICS+x}" ]]; then
  export VOLT_REVIEW_PRIVATE_DIAGNOSTICS=1
fi

# Source-run performance logs contain metadata only. Preserve an explicit opt-out.
if [[ -z "${VOLT_BACKGROUND_JOB_DIAGNOSTICS+x}" ]]; then
  export VOLT_BACKGROUND_JOB_DIAGNOSTICS=1
fi

NODE_BIN="node"
if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  if command -v node.exe >/dev/null 2>&1; then
    NODE_BIN="node.exe"
  else
    echo "node not found. Install Node.js and ensure it is available on PATH." >&2
    exit 1
  fi
fi

CLI_PATH="$SCRIPT_DIR/packages/coding-agent/src/cli.ts"
if [[ "$NODE_BIN" == "node.exe" ]]; then
  if command -v wslpath >/dev/null 2>&1; then
    CLI_PATH="$(wslpath -w "$CLI_PATH")"
  elif command -v cygpath >/dev/null 2>&1; then
    CLI_PATH="$(cygpath -w "$CLI_PATH")"
  fi
fi

"$NODE_BIN" --experimental-strip-types --conditions=volt-source "$CLI_PATH" --volt-test ${ARGS[@]+"${ARGS[@]}"}
