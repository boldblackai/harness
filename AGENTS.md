# harness

## Project Overview

**Harness** is a portable containerized environment for running coding agents. See README.md for more project details.

**Documentation website:** Built with [Zensical](https://zensical.org) from `docs/`. Config in `zensical.toml`. Deploys to GitHub Pages via `.github/workflows/docs.yml`, which also runs a build-only check on PRs that touch `docs/`, `zensical.toml`, or the workflow itself (so doc build failures are caught before merge). Build locally with `pip install zensical && zensical build --clean` (CI uses `uv tool install zensical==0.0.43`). Canonical URL is `https://harness.boldblack.ai/docs/` (`site_url` in `zensical.toml`): the marketing site (boldblackai/harness-site, AWS Amplify) mirrors the published Pages tree into its build via `scripts/fetch-docs.py` and serves it at `/docs/`; the Pages deploy optionally pings an Amplify rebuild webhook (`AMPLIFY_DOCS_WEBHOOK_URL` secret). Zensical emits relative links, so the tree is relocatable — keep it that way (no absolute-internal-link builds).

## Commands

```bash
pnpm build            # Compile TypeScript → bin/harness.js
make build            # Same via Makefile
make image            # Build all Docker images (base + agent variants + egress-proxy)
make image-base       # Build base image only
make image-opencode   # Build opencode variant
make image-hermes     # Build hermes variant
make image-freehand   # Build freehand variant
make image-egress-proxy # Build the egress gateway image (squid)
pnpm link --global    # Make `harness` CLI available globally for local testing
pnpm lint             # Run all linters (biome, markdownlint, shellcheck, hadolint, actionlint)
pnpm format           # Auto-format with Biome
pnpm test:e2e         # Run e2e CLI tests (uses a docker shim, no real docker needed)
```

System linters (`shellcheck`, `hadolint`, `actionlint`) must be installed separately (`brew install shellcheck hadolint actionlint`).

## Architecture

All CLI logic lives in `src/harness.ts` (compiles to `bin/harness.js`). It:

1. Parses CLI args via `minimist`
2. Selects an adapter (`PiAdapter`, `OpenCodeAdapter`, `HermesAdapter`, or `FreehandAdapter`) based on `--agent` flag
3. Constructs and spawns a `<runtime> run` command (auto-detects Apple's `container` CLI if on PATH on macOS, otherwise uses `docker`; set `HARNESS_CONTAINER_RUNTIME=docker` to force docker) that mounts `$PWD` and passes the prompt via stdin or `-e`

**Adapter pattern:** Each adapter implements how to invoke the agent binary inside the container (command, flags, env vars). Adding a new agent means adding a new adapter class and registering it in the `ADAPTERS` map.

### Image structure

The project uses a **multi-image architecture** with a shared base and agent-specific variants:

| Image | Dockerfile | Tag pattern | Contents |
|-------|-----------|-------------|----------|
| Base (pi) | `Dockerfile` | `<version>` | Debian stable-slim, Node.js v24, pnpm, `git`, `pi-coding-agent`, `gh`, `mise`, `tini`, `fd`, `ripgrep`, `jq` |
| OpenCode | `Dockerfile.opencode` | `opencode-<version>` | Base + `opencode-ai` |
| Hermes | `Dockerfile.hermes` | `hermes-<version>` | Base + `uv`, `cosign`, `tirith`, Python venv with `hermes-agent` (incl. MCP SDK), `python-telegram-bot`, `croniter`, `faster-whisper` (STT), `kokoro-onnx` (TTS) |
| Freehand | `Dockerfile.freehand` | `freehand-<version>` | Base + `uv` (+ `cosign` for the build-time uv attestation check only, removed afterwards; system `python3`/`python3-snappy` exist only for the build-time snappy decompression and are purged `--auto-remove` in the same layer, so they never ship — the runtime is entirely the uv-managed CPython venv, unlike hermes which keeps system python3/sqlite3), Python 3.14 venv with `freehand-ai` pinned from PyPI, and `/etc/harness/freehand-services.json` generated at build from the installed package's own SERVICES table — Microsoft's minimal one-bash-tool agent harness |
| Egress proxy | `Dockerfile.egress-proxy` | `egress-proxy-<version>` | Debian stable-slim + `squid` (no base image); gateway for `--egress` — squid.conf is generated per run by the CLI and mounted in, nothing baked in |

The image tag is selected at runtime based on `--agent`: pi uses `<version>`, others use `<agent>-<version>`.

### Key subsystems

**Egress control (opt-in, two tiers):** `--network <name>` (Tier 1) passes an existing container network through to the runtime verbatim (`--network host` warns). `--egress <allowlist>` (Tier 2, docker-only — the apple runtime fails closed) creates a per-run `--internal` network plus a squid egress gateway container (`egress-proxy-<version>` image) attached to both the internal network (static IP `.2`) and the default bridge. The agent container gets `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` (+`NODE_USE_ENV_PROXY=1`, a Node ≥24 built-in that makes `fetch`/undici honor the proxy env vars) injected after `--env-file` (last wins), and on Linux `--add-host host.docker.internal:<egress-net gateway .1>` (the network's own gateway; `host-gateway` is off-subnet and unreachable from `--internal`). The fence is the topology (`--internal` = no external route except via the gateway), not the env vars. Allowlist grammar: exact host, `.domain`/`*.domain` suffix, `host.docker.internal[:port]` (direct, never proxied), `@file`, or `none`. `none` and host-local-only lists select local-only mode (internal network, host reachable, no gateway, no external route). Squid config generation splits exact and suffix entries into separate dstdomain ACLs (squid 6 rejects mixed single-ACL lines). Non-443 ports are rejected in v1 (raw-TCP deferred — see `rfcs/2026-10-08_egress_allowlist.md`). Subnet pool `192.0.2.0/24` in /29s, override with `HARNESS_EGRESS_SUBNET`; stale `harness-egress-*` networks are swept on the next `--egress` run. `--egress` + `--network` is a hard error.

**Cosign image verification (`verifyImage`):** On every run (unless `--no-verify` or `HARNESS_IMAGE_TAG` is set), harness verifies the container image was signed by the official CI workflow and carries a valid SLSA provenance attestation. Verified digests are cached at `~/.cache/harness/cosign-verified.json`. Requires `cosign` installed on the host.

**Container runtime selection:** The host container runtime is abstracted behind a `ContainerRuntime` interface in `src/harness.ts` with two implementations: `DockerRuntime` (default on non-macOS) and `AppleContainerRuntime` (Apple's native `container` CLI for macOS 26 / Apple Silicon). By default harness auto-detects: on macOS (`process.platform === "darwin"`), if `container` is on PATH it is preferred; on every other platform docker is used — the gate exists because apple/container ships for macOS only, so a same-named binary on a Linux PATH is an unrelated tool that must not hijack selection. Set `HARNESS_CONTAINER_RUNTIME=docker` to force docker; `=apple` is a deprecated explicit alias (warns, still selects the apple runtime, kept so existing configs don't hard-fail); any other value is a hard error. The runtime owns the binary name, the pull subcommand (`docker pull` vs `container image pull`), local digest lookup (`docker image inspect --format` Go-template vs `container image inspect` JSON → `data[0].configuration.descriptor.digest`, rebuilt into `repo@sha256:<digest>`), and the final `run` argv. The apple path emits `-i`/`-t` separately (no clustered `-it`), space-separated capability flags (`--cap-drop ALL` not `--cap-drop=ALL`), and **omits** `--security-opt` entirely — `apple/container` has no such option, and its microVM isolation (per-workload guest kernel under Apple's Virtualization framework) subsumes the host-kernel role of the `block-af-alg.json` seccomp profile; `--cap-drop=ALL --cap-add=NET_RAW` stays (capabilities are supported). A `container --version` prerequisite probe runs before any spawn and prints an install hint if the binary is missing. Everything else (adapters, `persistMounts`, skills/context-file mounts, ephemeral logic, cloud-mode env, image-tag selection, entrypoints, Dockerfiles, CI) is runtime-agnostic and unchanged. The cosign verified-digest cache is keyed by digest, not runtime, so a digest verified under one runtime is a cache hit under the other.

**Persistence:** Interactive runs (no `-p`, no piped stdin, no `--ephemeral`) — plus every `harness desktop` run, which keeps persistence ON unless `--ephemeral` — store persistence data at `$XDG_DATA_HOME/harness/<normalized-cwd>/<agent>/` (defaults to `~/.local/share/harness/`). The `<normalized-cwd>` is computed by `normalizeCwd()`: strips `os.homedir()` prefix, replaces `/` with `_`, uses `_home` if empty. Each adapter declares its own mount points via `persistMounts()`. The container's `~/.config` is persisted at the project (cwd) level — `<persist-root>/../xdg_config` → `/home/harness/.config` (one level above the per-agent root, shared across all agents working in the same project; for opencode the per-agent `.config/opencode` mount nests inside it). Per-agent persistence includes: `<persist-root>/mise/` → `/home/harness/.local/share/mise` (tools/plugins, `MISE_DATA_DIR`), `<persist-root>/mise-state/` → `/home/harness/.local/state/mise` (trust settings, `MISE_STATE_DIR`), and `<persist-root>/npm/` → `/home/harness/.local/share/npm` (pi adapter only: extensions/skills installed via `npm install -g`, `NPM_CONFIG_PREFIX`). freehand mounts its whole home at `<persist-root>/` → `/home/harness/.freehand` (auth, config, sessions, personal skills, per-folder trust answers) — the same single-root shape as hermes' `~/.hermes` mount. One-shot runs are implicitly ephemeral. A deprecation warning is emitted if an old `.harness/` directory exists in the CWD.

**Home-directory guard:** After arg parsing, if the resolved cwd equals the resolved home directory (via `fs.realpathSync`, so symlinked homes still match) and `--mount-entire-home` is not passed, harness exits with an error. Mounting all of `$HOME` into the container would expose dotfiles, credentials, and SSH keys to the agent and produce a noisy workspace. The guard only applies when the cwd is what gets mounted, so `--file` mode (single-file mount) is unaffected. `--mount-entire-home` opts back in for the rare case where mounting `$HOME` is intended.

**User skills:** By default, harness bind-mounts the host user's skills directories into the container so agents can discover and use custom skills. Two source directories are checked (only if they exist on the host):

- `~/.agents/skills` → `/home/harness/.agents/skills`
- `~/.claude/skills` → `/home/harness/.claude/skills`

Skills mounting applies to all run modes (interactive, one-shot, `--file`). Non-existent directories are silently skipped. Disable with `--no-skills`.

**Entrypoints:** Each variant has its own entrypoint that seeds default configs into the agent's home directory and selects local vs cloud mode based on the `HARNESS_CLOUD_MODE` env var. In-container self-update notifications are disabled per agent (#100): pi sets `PI_SKIP_VERSION_CHECK` in `entrypoint.sh`, opencode sets `OPENCODE_DISABLE_AUTOUPDATE` in `entrypoint-opencode.sh`, and hermes stamps `~/.hermes/.install_method` as `docker` in `entrypoint-hermes.sh`. All three entrypoints source `/etc/harness/setup-env.sh` (`setup-env.sh` in the repo, baked into the base image) for shared environment setup — it sets `GIT_CONFIG_GLOBAL=/home/harness/.config/gitconfig` (after `mkdir -p ~/.config`): git's default `~/.gitconfig` is NOT persisted by harness, but `~/.config` is (project-level), so this routes an identity set via `git config --global` into a file that survives across runs. On first run it also seeds that gitconfig with the `gh` credential helper for `github.com` / `gist.github.com`, so HTTPS git operations authenticate via the token `gh` stores after `gh auth login`; the seed is skipped once the file exists so later manual edits are preserved.

- `entrypoint.sh` (pi) — seeds pi defaults from `/etc/harness/pi-defaults`; disables pi self-update checks
- `entrypoint-opencode.sh` — without `HARNESS_CLOUD_MODE`, sets LM Studio config and default model; with `HARNESS_CLOUD_MODE`, does nothing (agent auto-detects from env vars)
- `entrypoint-hermes.sh` — minimal entrypoint (hermes self-seeds on first run); on first run also runs `hermes skills tap add boldblackai/skills` so the public skills marketplace is discoverable via `hermes skills search` / `install` (#163). With `HARNESS_DESKTOP=1` (set by the `harness desktop` subcommand) it additionally wires the Webapp: sets `webapp.enabled/host/port` config, generates the first-boot sign-in credentials (password from `HARNESS_DESKTOP_PASSWORD` or generated once, persisted 0600 in `~/.hermes/.env`, printed at every start), launches the Webapp, then hands PID 1 to `hermes gateway run --replace` so it serves until the container stops. With `HARNESS_DESKTOP_SERVE_ONLY=1` (the subcommand always sets it) no agent command runs at all; without it a passed command runs as a child first, then the same gateway handover. An image without the baked Webapp bundle errors loudly — serve-only exits (nothing to run), command mode continues without the Desktop
- `entrypoint-freehand.sh` — first-run config seeding only (freehand never overwrites its own config.json, and neither does the entrypoint): local mode copies `freehand/local-config.json` (LM Studio via the OpenAI-compatible Chat Completions provider, `auth: none`) to `~/.freehand/config.json`; cloud mode seeds freehand's flat session-default keys from `FREEHAND_PROVIDER` (a protocol, or one of the seeded services: `openrouter`, `zai`, `gemini`) or by sniffing the env file (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `ZAI_API_KEY`/`GLM_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`; an `OPENAI_API_KEY` seeds the default `openai-responses` provider), and replaces a byte-identical untouched local seed so a local→cloud switch works for any of those keys without clobbering user edits. The seed values are not hardcoded: the image build generates `/etc/harness/freehand-services.json` from the installed package's own SERVICES table (the values' single home — a freehand-ai bump regenerates it, an upstream refactor fails the build), and the entrypoint reads it with jq; a missing file/entry hard-errors before any config is written. The `GLM_API_KEY`/`GOOGLE_API_KEY` aliases export on every run, cloud or local (a persisted cloud-seeded config must keep resolving its `api_key_env` under `-e --local`, since the entrypoint never rewrites it; the guards no-op in genuine local mode). A `FREEHAND_PROVIDER` value that is neither a protocol nor a seeded service hard-errors before anything is written — freehand rejects an unknown provider at every startup, and the entrypoint never rewrites an existing config. It also bridges the mounted user-skills dir into freehand's personal-skills path (`~/.freehand/skills` → `~/.agents/skills` symlink; freehand reads `.agents/skills` only as a *project* dir of a trusted folder). No self-update suppression needed (#100): freehand has no startup version check. The entrypoint creates `~/.freehand` mode 0700 — freehand's own posture for its credentials home (#412) — so a fresh/ephemeral home is never world-readable just because the entrypoint made it first; a mounted persistence root keeps its host-side mode. Its input paths (`HARNESS_SETUP_ENV`, `HARNESS_FREEHAND_HOME`, `HARNESS_FREEHAND_LOCAL_SEED`, `HARNESS_FREEHAND_SERVICES`, `HARNESS_AGENTS_SKILLS_SRC`) default to the production locations and are overridden only by the e2e suite's scratch tree.

**Cloud/local mode:** When `-e` is passed without `--local`, harness injects `HARNESS_CLOUD_MODE=1` into the container, signaling entrypoints to skip local defaults and let agents auto-detect providers from whatever API keys are in the env file. Without `-e` (or with `-e --local`), entrypoints use local mode (LM Studio, local configs). This is agent-agnostic — any provider key in the env file works without hardcoding specific variable names. For hermes cloud mode with multiple provider keys in the env file, set `HERMES_PROVIDER` (e.g. `zai`, `openrouter`) in the env file to pin the provider instead of relying on auto-detect (#132). For freehand, `FREEHAND_PROVIDER` accepts a protocol (`openai-responses`, `openai-chat`, `anthropic`, `copilot`) or one of the seeded services (`openrouter`, `zai`, `gemini`); single-provider env files for OpenAI (the default provider), Anthropic, OpenRouter, Z.AI (`GLM_API_KEY` aliased) and Gemini (`GOOGLE_API_KEY` aliased) are seeded automatically.

**Dependency cooldown:** All dependencies must be at least 7 days old before upgrading. pnpm enforces this at build time via `PNPM_CONFIG_MINIMUM_RELEASE_AGE=10080`. uv enforces the same cooldown via `--exclude-newer=$(date -u -d '7 days ago' '+%Y-%m-%dT%H:%M:%SZ')` passed directly to `uv pip install` in `Dockerfile.hermes` and `Dockerfile.freehand`. hermes-agent is installed via `git clone` and therefore bypasses uv's cooldown; the `check-deps` skill enforces the 7-day window manually by parsing the release date from the `vYYYY.M.DD` tag format. freehand-ai is pinned by exact PyPI version and resolved under the same `--exclude-newer` window as every other dependency; a per-package `--exclude-newer-package` exemption is the exception, not the default — it applies only when a fresh pin ships younger than 7 days (owner ruling, the hermes v1.0.1 precedent) and is dropped again once the pin crosses 7 days (done for the 0.1.5 pin on 2026-12-21). The `check-deps` skill still checks the pin's PyPI publish date (GitHub release tags are `v`-prefixed and can run ahead of PyPI — always check PyPI, which is what the Dockerfile installs). For other deps (gh, cosign, etc.), the `check-deps` skill checks the GitHub release publish date against the 7-day window.

**Agent configs:** `pi/models.json`, `opencode/lmstudio.json`, `opencode/openrouter.json`, `opencode/anthropic.json`, `opencode/openai.json`, `opencode/google.json`, `opencode/zai.json`, `freehand/local-config.json` define provider/model settings copied into the container.

## CI/CD

The GitHub Actions workflows (`.github/workflows/`):

- **`docker.yml`** — Builds and pushes multi-arch (amd64 + arm64) images to `ghcr.io/boldblackai/harness` on push to `main` and on release tags. Signs images with cosign and attests SLSA provenance. Builds base first, then the opencode, hermes, and freehand variants in parallel using the base image digest.
- **`lint.yml`** — Runs `pnpm lint` on push to `main` and on PRs.
- **`e2e.yml`** — Runs `pnpm test:e2e` on all branches and PRs. Tests against Node 22 and 24.
- **`pr-build.yml`** — Builds all four Docker images (base + variants) on PRs using a local registry to catch build failures before merge.
- **`docs.yml`** — Builds the Zensical docs site. On push to `main` (and `workflow_dispatch`) it deploys to GitHub Pages; on PRs that touch `docs/`, `zensical.toml`, or the workflow it runs a build-only check (the `build` job) without deploying. The `deploy` job is gated with `if: github.event_name != 'pull_request'` and the Pages artifact upload is skipped on PRs.

Custom composite action: `.github/actions/attest-provenance` for SLSA provenance attestation.

## Tests

`examples/github-app-auth/` is an optional AWS SSM-backed GitHub App helper for Hermes gateways; it does not alter the image or default PAT path. See `docs/github-app.md` and its RFC. Run its tests with `uv run --with-requirements examples/github-app-auth/requirements-test.txt python -m unittest discover -s examples/github-app-auth/tests -v`. They simulate AWS/GitHub and use temporary Git config files. `.github/workflows/github-app-auth.yml` runs these tests on example changes. Keep helper dependencies aligned with the shipped Hermes version.

E2E tests in `tests/e2e/*.test.mjs` (with shared helpers in `helpers.mjs`) use a docker shim (a fake `docker` binary that prints `DOCKER_INVOKED <args>`) to exercise the full CLI without requiring Docker. Files run in lexicographic order: `adapters → mounts → parsing → persistence → runtime`. Tests cover:

- Argument parsing and validation (`--help`, unknown agent, missing files)
- Adapter behavior (pi, opencode, hermes, freehand command construction)
- Image tag selection per agent
- Security flags (`--cap-drop=ALL`, `--security-opt`, etc.)
- Port publishing (`--port`, docker `-p` spec syntax, forwarded identically under both runtimes)
- Network passthrough (`--network`, forwarded identically under both runtimes; `--network host` warns)
- Persistence vs ephemeral behavior (TTY detection, `--ephemeral`, `-p`)
- Volume mount construction (file vs directory, adapter-specific mount points, npm persistence)
- `--env-file` forwarding across all adapters
- `--model` handling (local vs env-file mode, `--provider ollama` injection)
- Cloud/local mode (`HARNESS_CLOUD_MODE`, `--local` flag)
- User skills mounting (`~/.agents/skills`, `~/.claude/skills`, `--no-skills` flag)
- Egress control (`tests/e2e/egress.test.mjs`, recording docker shim): `--egress` lifecycle (network create/rm, gateway run, bridge attach), proxy env ordering vs `--env-file`, entry-grammar validation errors, `--egress`+`--network` mutual exclusion, apple-runtime fail-closed, local-only mode (`none` and host-local-only lists), mixed exact+suffix allowlists, `HARNESS_EGRESS_SUBNET` handling, unchanged-default-argv regression
- Entrypoint seeding behavior (`tests/e2e/freehand-entrypoint.test.mjs`, fetch-retry pattern — executes the real `entrypoint-freehand.sh` via `bash` against a scratch tree): local seed copy, 0700 fresh-home mode, no-clobber of user configs, local→cloud seed replacement, the full cloud provider-key sniff matrix + GLM/GOOGLE alias exports, `FREEHAND_PROVIDER` precedence/protocol passthrough/unknown-provider hard-error, the personal-skills bridge (symlink created, real dir preserved, dangling link replaced), and the services-file failure paths (missing file/preset hard-error, absent is fine when no seed is written). The scratch tree is wired through the entrypoint's `HARNESS_SETUP_ENV` / `HARNESS_FREEHAND_HOME` / `HARNESS_FREEHAND_LOCAL_SEED` / `HARNESS_FREEHAND_SERVICES` / `HARNESS_AGENTS_SKILLS_SRC` overrides, which default to the production paths and are never set in production; the services fixture mirrors the build-generated `/etc/harness/freehand-services.json` (whose real values are derived from the installed freehand package, so drift is caught at image build, not in these tests)

Run with: `pnpm test:e2e` (requires `pnpm build` first).

### Coverage

The e2e workflow enforces 80% line/branch/function coverage thresholds via Node.js built-in `--experimental-test-coverage`. Locally, run: `pnpm test:coverage` (requires `pnpm build` first).

## RFCs

Significant changes, architectural decisions, and new features should be proposed as RFCs in the `rfcs/` directory. RFCs use the format `rfcs/YYYY-MM-DD_short_title.md` with the following structure:

- `# Title` — short descriptive title
- `**Date:**` — proposal date (ISO format)
- `**Status:**` — `Proposed`, `Accepted`, `Implemented`, or `Rejected`
- `## Goal` — what the RFC aims to accomplish
- Remaining sections are free-form but typically include motivation, technical details, migration notes, and an implementation checklist

See `rfcs/2025-05-23_agent_persistence.md` for a complete example.

## Rules

- Keep `README.md` and `AGENTS.md` updated when changing CLI flags, options, architecture, Dockerfiles, CI workflows, or any behavior. If you change how something works, update both files to reflect it.
- All fenced code blocks in markdown files MUST specify a language (e.g. `bash`, `typescript`, `text`). This is enforced by markdownlint rule MD040.
- All dependencies in Dockerfiles MUST be pinned: base images by digest, multi-stage source images by version tag, npm/pnpm packages by exact version, git-cloned agents by tag or commit SHA.
- All downloaded binaries in Dockerfiles MUST include checksum verification (sha256sum).
- When adding a new agent adapter: add the class, register it in `ADAPTERS`, create a `Dockerfile.<name>`, `entrypoint-<name>.sh`, and update `Makefile` with `image-<name>` target.
- E2E tests must remain runnable without Docker (shim-based).
- GitHub Actions in `.github/workflows/` MUST pin third-party actions by full commit SHA (e.g. `actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd`), not by tag (e.g. `actions/checkout@v5`). Include the version tag as a comment for readability. Local actions (`uses: ./.github/actions/...`) are exempt.
