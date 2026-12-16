---
icon: lucide/hand
---

# freehand

[`freehand`](https://github.com/microsoft/FreeHand) is Microsoft's minimal agent harness: one `bash` tool, a short purely descriptive prompt, and a context the model prunes itself. It has no sandbox of its own — the container is the security boundary. Use it with a frontier model; with smaller models the preset-tool agents do better.

## Local mode

```bash
npx @boldblackai/harness -a freehand -p "add tests"
```

LM Studio via its OpenAI-compatible endpoint, `gemma-4-e4b` by default.

## Cloud mode

Pass `--env-file` to enter cloud mode. Supported keys:

- `OPENAI_API_KEY` (the default provider)
- `ANTHROPIC_API_KEY`
- `OPENROUTER_API_KEY`
- `ZAI_API_KEY` (or `GLM_API_KEY`)
- `GEMINI_API_KEY` (or `GOOGLE_API_KEY`)

```bash
echo "OPENROUTER_API_KEY=sk-or-***" > .env
npx @boldblackai/harness -a freehand -e .env -p "refactor the auth module"
npx @boldblackai/harness -a freehand -e .env -m claude-opus-5-5 -p "add tests"
```

A single-provider env file gets the matching provider settings seeded automatically on first run. Pin explicitly with `FREEHAND_PROVIDER` in the env file — a protocol (`openai-responses`, `openai-chat`, `anthropic`, `copilot`) or a seeded service (`openrouter`, `zai`, `gemini`); any other value aborts the run instead of writing a config freehand would reject at every startup.

ChatGPT sign-in cannot complete inside the container (its OAuth redirect is loopback-bound) — use an API key, or sign in on the host into the persistence directory and harness mounts it:

```bash
FREEHAND_HOME=~/.local/share/harness/<project>/freehand freehand login
```

The `-m` flag takes a bare model name.

## Force local mode

To pass env vars but stay in local mode:

```bash
npx @boldblackai/harness -a freehand -e .env --local -p "refactor the auth module"
```
