# Freehand adapter (microsoft/FreeHand)

**Date:** 2026-12-14
**Status:** Accepted — phase 1 (adapter, image, persistence, CI) implemented; phase 2 (`harness desktop -a freehand` + loopback-default publishes) pending

## Goal

Add `freehand` as a fourth agent adapter (`harness -a freehand`, image `ghcr.io/boldblackai/harness:freehand-<version>`), so Microsoft's minimal "leave the decisions to the model" agent runs inside the same sandboxed, persisted, egress-controlled runtime harness already provides for pi, opencode and hermes.

## What FreeHand is

[microsoft/FreeHand](https://github.com/microsoft/FreeHand) is a research agent harness from Microsoft's AgentOpt series (paper: [arXiv 2612.02442](https://arxiv.org/abs/2612.02442), MIT, ~9.9k stars, created 2026-11-17). Its thesis is the opposite of mainstream harnesses: a ~200-word purely descriptive runtime prompt, exactly one `bash` tool, model-set command timeouts, and a context the model prunes itself. In their benchmarks it scores highest and costs least against Codex, Claude Code, Gemini CLI, OpenCode, Pi and DeepSeek Harness — with frontier models.

Why it fits harness specifically:

- **It has no sandbox and says so.** "Freehand has no sandbox: the model's commands run with your permissions and nothing asks first. Use a container or VM for code you do not trust." Upstream publishes its own container guide (`docs/container.md`). The container *is* the security boundary — which is exactly harness's value proposition. This is the strongest philosophical match of any adapter so far.
- **Python CLI on PyPI** (`freehand-ai`, Python 3.10+), pure-Python wheel, uv-installable, macOS/Linux. No build toolchain needed in the image — a much simpler Dockerfile than the hermes variant.
- **Agent Skills format**: FreeHand skills are the same `SKILL.md` convention, and it already reads project `.agents/skills/` directories — the same layout harness bind-mounts.

## Viability findings (spike, 2026-12-14)

Installed `freehand-ai==0.1.3` into this very container (a hermes-variant harness image) with `uv tool install` and probed the behavior that matters to harness. All evidence below is from that run, with source citations from the installed package.

| # | Question | Result |
|---|----------|--------|
| 1 | Installs on our image stack? | Yes — cleanly, on the uv-managed Python 3.14.10 that `Dockerfile.hermes` already provisions, aarch64. `freehand --version` → `freehand 0.1.3`. |
| 2 | Headless one-shot (`-p`) never blocks on a TTY prompt? | Yes. Keyless run prints sign-in guidance and exits 2; invalid key fails with a clean `HTTP 401` message and exits 1. No hang, no prompt, no traceback. |
| 3 | Folder-trust prompt blocks headless runs? | No. `cli.py:50` `UNTRUSTED_HEADLESS`: an untrusted folder just skips its `AGENTS.md`/project skills with a stderr note ("run `freehand` here once and trust the folder"). The trust picker only appears in interactive sessions. |
| 4 | CLI surface maps onto harness needs? | `-p/--print TASK` (+ `-p -` from stdin, `--json` events), `-c`, `--model`, `--provider {openai-responses,openai-chat,anthropic,copilot}`, `--api-base`, `--api-key-env`, `--effort`. Harness needs only `-p`, `--model`, and bare `freehand` for interactive. |
| 5 | Credentials from env vars (→ `--env-file` cloud mode)? | Yes: `OPENAI_API_KEY` (default provider), `ANTHROPIC_API_KEY` (with `--provider anthropic`), any custom var via `--api-key-env`/config `api_key_env` (e.g. `OPENROUTER_API_KEY`). The 401 error message itself points at `$OPENAI_API_KEY`. |
| 6 | Single persistence root? | Yes: everything under `$FREEHAND_HOME` (default `~/.freehand`) — `auth.json` (0600), `config.json`, `AGENTS.md`, `skills/`, `sessions/`, `models.json`. One persist mount, same shape as hermes. |
| 7 | Global context files? | Personal `AGENTS.md` lives at `~/.freehand/AGENTS.md` (`session.py:993`) — a direct `contextDir()` match. Project `AGENTS.md`/`CLAUDE.md` are read from the repo root down to cwd when the folder is trusted; the trust answer is stored in `config.json` keyed by cwd path, so it persists across runs at the stable `/workspace` mount. |
| 8 | Local mode (LM Studio)? | `--provider openai-chat` + `--api-base http://host.docker.internal:1234/v1` (+ `"auth": "none"` in config) targets a local OpenAI-compatible server with no key. Same seeding pattern as the pi/hermes entrypoints. |
| 9 | Self-update to disable (#100 parity)? | None needed: `freehand update` is a manual subcommand; there is no startup version check in the CLI. |
| 10 | `freehand doctor`? | Works offline (no API calls) — a useful post-build smoke check for the image. |
| 11 | `freehand web` (desktop equivalent)? | Bind is hardcoded loopback (`server.py:1222` `ThreadingHTTPServer(("127.0.0.1", port))`; no `--host` flag) and the Host-header/DNS-rebinding check only accepts `127.0.0.1:<port>` / `localhost:<port>` (`server.py:747`), so a proxy on a *different* port is rejected. Reachable anyway via a port-matched in-container bridge — see "Desktop mode" below; scoped as phase 2. |
| 12 | Model catalog downloads at build/normal use? | No — a models.dev snapshot ships inside the package; `--sync` is the only network fetch, user-initiated. |

## Dependency cooldown status

- **Pinned: `0.1.5` (PyPI, published 2026-12-09, 5 days old)** — pinned ahead of the 7-day window by owner ruling (the hermes v1.0.1 precedent), via the per-package `--exclude-newer-package 'freehand-ai=2999-01-01T00:00:00Z'` exemption in `Dockerfile.freehand`; every transitive dependency keeps the `--exclude-newer` cooldown. 0.1.5 carries the security fixes we wanted: terminal control-sequence stripping from model output (#422) and `~/.freehand` created 0700 (#412; 0.1.3 created it 755 — the fix confirmed by running 0.1.5 locally: the home is created mode 700).
- Re-verified against 0.1.5 on the image's Python 3.14.10 stack: identical CLI surface (same flags; `acp` is a new subcommand we don't use), keyless `-p` exit codes, headless trust behavior, and byte-identical openrouter/zai/gemini preset values (the entrypoint's seeds).
- The `check-deps` skill tracks the pin's PyPI publish date; once the pin is ≥7 days old the exemption flag can be dropped. GitHub release tags are `v`-prefixed and can run ahead of PyPI — always check PyPI, which is what the Dockerfile installs.

## Design

### Adapter (`src/harness.ts`)

```typescript
class FreehandAdapter implements AgentAdapter {
  buildCommand({ prompt, model }: AgentOptions): string[] {
    const args: string[] = [];
    if (model) args.push("--model", model);
    if (prompt !== null) args.push("-p", prompt);
    return ["freehand", ...args];
  }

  persistMounts(): PersistMount[] {
    return [{ hostSubpath: "", containerPath: "/home/harness/.freehand" }];
  }

  contextDir(): string {
    return "/home/harness/.freehand";
  }
}
```

Register in `ADAPTERS` and `AGENT_NAMES`, update the `USAGE` agents list. Image tag falls out of the existing `getImage()` rule (`freehand-<version>`). No `extraDockerArgs` needed — env-file vars pass straight through to the child process.

**Cloud-mode provider selection (resolved)**: the default provider is `openai-responses`; other services need `provider`/`api_base`/`api_key_env` in `config.json`. Upstream applies its named service presets (openrouter, zai, gemini, deepseek, kimi, qwen, zhipu, minimax, xai, groq, mistral, bedrock, azure — values in freehand's `session.py SERVICES`) only via interactive `freehand login`, which the env-file flow has no equivalent of. The entrypoint therefore seeds the flat session-default keys itself, only while `config.json` does not exist (never overwriting user edits — freehand refuses to clobber its own config, and so does the entrypoint; an untouched local seed is byte-compared and replaced so local→cloud switches work):

1. `FREEHAND_PROVIDER` in the env file: a protocol (`openai-responses`, `openai-chat`, `anthropic`, `copilot`) or one of the seeded services (`openrouter`, `zai`, `gemini`) — the same pin-a-provider pattern as `HERMES_PROVIDER` (#132).
2. First-run sniff: the first service key present in the env file — `OPENAI_API_KEY` (selects the default provider, seeded explicitly as `{"provider": "openai-responses"}` so a local→cloud switch replaces an untouched LM Studio seed), `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `ZAI_API_KEY` (or `GLM_API_KEY`, aliased), `GEMINI_API_KEY` (or `GOOGLE_API_KEY`, aliased) — seeds that service's full preset (values verified byte-identical to freehand's own `SERVICES`).

### Dockerfile.freehand

Mirrors the uv provisioning block of `Dockerfile.hermes` (same digest-pinned, attestation-verified uv stage) and nothing else — no cosign, no tirith, no git clone, no web build:

```dockerfile
ARG BASE_IMAGE=ghcr.io/boldblackai/harness:latest
ARG UV_DIGEST=sha256:...            # same multi-arch index pin as Dockerfile.hermes

FROM ghcr.io/astral-sh/uv@${UV_DIGEST} AS uv-src
FROM ${BASE_IMAGE}

USER root
ENV UV_PYTHON_INSTALL_DIR=/usr/local/share/uv/python
COPY --from=uv-src /uv /usr/local/bin/uv
# (uv attestation verification block, copied from Dockerfile.hermes)

RUN uv python install --no-cache 3.14.10 \
 && uv venv /opt/freehand --python 3.14.10 \
 && VIRTUAL_ENV=/opt/freehand uv pip install --no-cache-dir \
      --exclude-newer="$(date -u -d '7 days ago' '+%Y-%m-%dT%H:%M:%SZ')" \
      'freehand-ai==0.1.3' \
 && ln -sf /opt/freehand/bin/freehand /usr/local/bin/freehand \
 && rm -rf /root/.cache/uv

COPY freehand/local-config.json /etc/harness/freehand-local.json
COPY entrypoint-freehand.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

USER harness
WORKDIR /app
ENTRYPOINT ["/tini", "--", "/entrypoint.sh"]
```

`uv pip install` gives the same 7-day cooldown enforcement (`--exclude-newer`) the hermes variant uses; the exact pin `freehand-ai==0.1.3` satisfies the manual check-deps rule. The wheel is pure Python — both arches build from the same instruction (proven on arm64 by the spike).

### entrypoint-freehand.sh

```bash
#!/bin/bash
set -e
. /etc/harness/setup-env.sh

FREEHAND_HOME="/home/harness/.freehand"
mkdir -p "$FREEHAND_HOME"

# Personal-skills bridge: harness mounts user skills at ~/.agents/skills;
# freehand looks for personal skills at ~/.freehand/skills. Symlink when the
# mount exists (skip with --no-skills, absent dirs stay absent).
if [ -d /home/harness/.agents/skills ] && [ ! -e "$FREEHAND_HOME/skills" ]; then
  ln -s /home/harness/.agents/skills "$FREEHAND_HOME/skills"
fi

if [ ! -f "$FREEHAND_HOME/config.json" ]; then
  if [ -z "$HARNESS_CLOUD_MODE" ]; then
    # Local mode: LM Studio via the OpenAI-compatible Chat Completions provider.
    cp /etc/harness/freehand-local.json "$FREEHAND_HOME/config.json"
  elif [ -n "$FREEHAND_PROVIDER" ]; then
    printf '{"provider": "%s"}\n' "$FREEHAND_PROVIDER" > "$FREEHAND_HOME/config.json"
  fi
fi

exec "$@"
```

`freehand/local-config.json` (image-baked, mirrors the pi/hermes local seeds):

```json
{
  "provider": "openai-chat",
  "api_base": "http://host.docker.internal:1234/v1",
  "auth": "none"
}
```

Implementation should verify `"auth": "none"` works for a keyless local server end-to-end against LM Studio (docs list it as the no-auth option for local OpenAI-compatible endpoints; the web UI presets for LM Studio/Ollama use the same mechanism).

### Desktop mode (`harness desktop -a freehand`) — phase 2

Second desktop target alongside hermes, reusing the same subcommand and env plumbing (`HARNESS_DESKTOP*`, implied port publish). Verified mechanics from the installed 0.1.3:

- **Loopback bind is hardcoded** (`server.py:1222`), no `--host` flag. Docker's `-p` DNAT targets the container's interface IP, so a loopback-bound server is unreachable through a plain publish — an in-container bridge is required regardless.
- **The Host-header check punishes naive proxies.** Allowed origins are exactly `127.0.0.1:<port>` / `localhost:<port>` (`server.py:747`, DNS-rebinding defense). Forwarding host:8080 → container 127.0.0.1:3001 breaks: the browser's `Host: localhost:8080` is rejected. The bridge must be **port-matched**: run `freehand web --port 3000` and forward `0.0.0.0:3000 → 127.0.0.1:3000`, so the Host header passes through unchanged.
- **Bridge**: socat via apt (matches the repo's unpinned-apt convention in `Dockerfile.hermes`), or a ~15-line Python TCP forwarder started by the entrypoint — zero new image deps.
- **The address/token flow maps onto the hermes-desktop precedent.** The startup URL carries a 24-byte token (`…/?token=…`, `server.py:1239`) exchanged once for an HttpOnly cookie — the token URL is the analogue of the password `harness desktop` prints. `freehand web --background --json` starts a daemon that outlives the caller and prints its address as one JSON line — the entrypoint primitive this needs: start it in `/workspace`, capture the address, print the host-side URL, keep PID 1 alive on the server.
- **Auth from the browser**: the web UI's Settings → Models saves keys into `auth.json` (persisted), so desktop users can sign in without an env file. ChatGPT OAuth still cannot complete in-container (its redirect listener is loopback-bound too); key-based auth is the documented path.
- **Publish default: loopback for both desktops.** A plain `3000:3000` forwards the credential-protected URL to the LAN (and Docker's iptables rules bypass ufw on Linux) — a bad precedent worth fixing rather than duplicating. Verified with the docker shim: `harness desktop --port 127.0.0.1:3000:3000` already works end-to-end today (host-ip prefix accepted, no duplicate implied spec, `HARNESS_DESKTOP_HOST_PORT` and the printed `localhost` URL still match). Change the implied spec in `desktopHostPort` to `127.0.0.1:3000:3000` for the freehand desktop AND flip the hermes desktop default in the same change (one line + `desktop.test.mjs` assertions + README/AGENTS.md + changelog — it changes existing hermes behavior). `--port 3000:3000` remains the explicit LAN opt-out (already recognized as "user published 3000", no duplicate pushed); `ssh -L` covers remote-browser cases.
- **Upstream ask** (nice-to-have): a `--host` / `FREEHAND_WEB_HOST` escape hatch for container use — aligned with upstream's own container guide. Not a blocker; the bridge works today.

Changes this needs beyond the phase-1 list: relax the desktop guard in `harness.ts` (currently implies hermes and hard-errors on any other agent) to accept `freehand`, a desktop branch in `entrypoint-freehand.sh`, and a desktop-mode e2e case in `desktop.test.mjs`.

## Gaps, risks, mitigations

| Risk | Severity | Mitigation |
|------|----------|-----------|
| Upstream is alpha (0.1.x, 6 releases in 4 weeks) | Medium | The adapter surface is 2 flags + 1 env var; drift blast radius is tiny. Cooldown rule keeps us off bleeding-edge releases. |
| 0.1.3 security posture: `~/.freehand` 755, no control-sequence stripping from model output | Medium | Terminal output crosses the docker boundary to the user's TTY. Bump to 0.1.5 when it clears cooldown + lands on PyPI (tracked via check-deps). The container still caps file/network blast radius. |
| ChatGPT OAuth sign-in cannot complete in-container (redirect to 127.0.0.1) | Low | Upstream-documented. Primary harness path is an API key in the `--env-file`; alternatively sign in host-side into the persist root (`FREEHAND_HOME=<persist-root>/freehand freehand login`) — the exact trick upstream's container guide recommends, and it works because harness mounts that directory. |
| Personal skills dir mismatch (`~/.agents/skills` vs `~/.freehand/skills`) | Low | Entrypoint symlink (above). Project skills (repo `.agents/skills`) are read natively when trusted. A `~/.claude/skills` bridge can follow if users ask. |
| Trust prompt on first interactive run in each project | Low | One-time TUI pick, persisted in `~/.freehand/config.json` at the stable `/workspace` cwd. Headless runs are unaffected (finding #3). |
| `--egress` allowlists must name the model API host | Low | Standard usage; document `api.openai.com` / `api.anthropic.com` (+ any gateway host) in the README egress section. |
| `freehand update` inside the container | Low | Manual-only subcommand; fails harmlessly against a root-owned `/opt/freehand` as the `harness` user. Nothing to suppress. |

## Implementation checklist

- [x] `src/harness.ts`: `FreehandAdapter`, register in `ADAPTERS`/`AGENT_NAMES`, extend `USAGE` agent list
- [x] `Dockerfile.freehand` (uv digest pin + attestation block copied from `Dockerfile.hermes`, `freehand-ai==0.1.5` pinned by owner ruling with the per-package `--exclude-newer-package` exemption; transitive deps keep the `--exclude-newer` cooldown)
- [x] `freehand/local-config.json` (local-mode seed)
- [x] `entrypoint-freehand.sh` (config seed incl. cloud provider sniff for anthropic/openrouter/zai/gemini + `GLM_API_KEY`/`GOOGLE_API_KEY` aliases, skills symlink, `exec "$@"`)
- [x] `Makefile`: `image-freehand` target; add to `image`
- [x] `package.json`: `lint:sh` += `entrypoint-freehand.sh`, `lint:docker` += `Dockerfile.freehand`
- [x] `.github/workflows/docker.yml`: `freehand` entries in `build-variant` and `merge-variant` matrices
- [x] `.github/workflows/pr-build.yml`: build `Dockerfile.freehand` on PRs
- [x] e2e tests: `adapters.test.mjs` (command construction with/without `-p`/`--model`, interactive PTY case), `mounts.test.mjs` (image tag `freehand-<version>`, `~/.freehand` persist mount, context dir), `parsing.test.mjs` (help text, cloud-mode loop), `desktop.test.mjs` (desktop stays hermes-only in phase 1)
- [x] `README.md` + `AGENTS.md`: adapter list, image table row, agent-specific notes (env vars, provider pinning, OAuth limitation)
- [x] `.agents/skills/check-deps/SKILL.md`: `freehand-ai` row (PyPI version/date, cooldown note, `v`-tag vs bare-version difference)
- [x] Verify: `pnpm build`, `pnpm lint:ts` (biome), markdownlint, shellcheck, `pnpm test:e2e` 181/181 pass locally; the exact `uv venv` + `uv pip install --exclude-newer-package 'freehand-ai=…' --exclude-newer 'freehand-ai==0.1.5'` RUN from the Dockerfile was executed and validated on this machine (a hermes-variant container), and every entrypoint branch was exercised (local seed, skills bridge, anthropic/openrouter/zai/gemini sniffs, key aliases on first and later runs, `FREEHAND_PROVIDER` precedence incl. protocol passthrough, OPENAI-wins rule, local→cloud seed replacement, no-clobber of user edits, real-skills-dir preservation). Host verification (2026-12-14): `make image-freehand` built the 0.1.5 image, and a live `docker run --rm -e HARNESS_CLOUD_MODE=1 -e OPENROUTER_API_KEY=… <image> freehand check` passed every step — model list, agent run (2 model calls), streaming, bash function tool call, multi-turn tool/status round trip, token accounting — a strictly stronger smoke than the offline `freehand doctor`.
- [x] Pinned `0.1.5` from the start (owner ruling; security fixes #422/#412) — drop the `--exclude-newer-package` exemption once the pin is ≥7 days old
- [x] Review follow-up (2026-12-14): the OPENAI_API_KEY sniff now seeds `{"provider": "openai-responses"}` (fresh homes and local→cloud switches behave uniformly), and `FREEHAND_PROVIDER` values outside the four protocols + the three seeded services hard-error before writing anything — an unknown provider is a hard startup error in freehand, and the entrypoint never rewrites an existing config
- [x] PR #238 review nits: the entrypoint creates `~/.freehand` mode 0700 (freehand's #412 posture kept on fresh/ephemeral runs; a mounted persistence root keeps its host-side mode), and `check-deps` lists `Dockerfile.freehand` beside hermes for the shared cosign/uv/CPython pins so bumps touch both files
- [x] Verification hardening (2026-12-15): fresh-home/mode checks for the 0700 fix are run against a disposable HOME in scratch (`mkdir -p -m 0700` in a temp dir: fresh dir → 0700 under umask 022; pre-existing dirs keep their mode). Rule: never exercise fresh-home/`rm` paths against the live agent homes — `~/.hermes` (and `~/.freehand` on a persisted install) are host bind mounts, so a recursive delete during mode testing destroys the persisted session store host-side with no trash; doing exactly that on 2026-12-14 took out `state.db` and all session history. Mount points only fail with "Device or resource busy" by luck of being mounts — `state.db` is a file on the same mount and has no such guard.
- [x] Review suggestion #2 (2026-12-15): the build-time `python3`/`python3-snappy` pair moved into the attestation RUN and is purged `--auto-remove` in the same layer (the base image's gnupg pattern), so those bytes never ship — previously they lingered in the final image despite being build-time-only. cosign's removal stays a final-RUN whiteout (it spans two RUNs), same as before.
- [x] Review suggestion #1 (2026-12-15): `tests/e2e/freehand-entrypoint.test.mjs` (23 cases, fetch-retry pattern) now executes the real `entrypoint-freehand.sh` against a scratch tree and locks the whole seeding matrix: local seed copy, 0700 fresh-home mode, no-clobber, local→cloud seed replacement, every provider-key sniff + the GLM/GOOGLE alias exports, `FREEHAND_PROVIDER` precedence/passthrough/unknown-provider hard-error, and the skills-bridge branches. The entrypoint takes four `HARNESS_*` path overrides (`HARNESS_SETUP_ENV`, `HARNESS_FREEHAND_HOME`, `HARNESS_FREEHAND_LOCAL_SEED`, `HARNESS_AGENTS_SKILLS_SRC`) that default to the production paths; production never sets them.
- [x] Review suggestion #4 (2026-12-15, the no-duplication form): the entrypoint's seed presets are no longer frozen copies of freehand's SERVICES table. The image build generates `/etc/harness/freehand-services.json` from the installed package's own `freehand.session.SERVICES` (`RUN /opt/freehand/bin/python -c …` after the venv install), and the entrypoint reads it via `service_seed()` (jq) — the values exist in exactly one place, so a freehand-ai bump that changes a preset regenerates the file at build time, an upstream refactor that moves SERVICES fails the build loudly, and a missing file/entry hard-errors before any config is written. The e2e suite grew to 26 cases with a services-fixture (mirroring the generated file) plus missing-file/missing-preset/absent-is-fine failure paths, via the new `HARNESS_FREEHAND_SERVICES` override. The sniff for openai/anthropic now derives too (their presets carry the provider + key env), so the seeds gained an explicit `api_key_env` — harmless, and exactly what freehand's own `login --default` flow implies.
- [x] Review suggestion #3 (2026-12-15): the GLM/GOOGLE alias exports moved above the cloud/local branch, so they run on every run. Only freehand had the failure mode (a persisted config naming an aliased `api_key_env` that survives into `-e --local`, where the entrypoint never rewrites it — opencode picks its config per run via env, hermes reconciles its config per mode, pi has no provider logic); the guards no-op genuine local mode. Locked by e2e case 27.
- [ ] Phase 2 — `harness desktop -a freehand`: relax the desktop agent guard (currently hermes-only), desktop branch in `entrypoint-freehand.sh` (port-matched 0.0.0.0→127.0.0.1 bridge, `freehand web --port 3000`, capture and print the token URL), `desktop.test.mjs` cases
- [ ] Phase 2 — loopback-default publish for BOTH desktops: implied spec becomes `127.0.0.1:3000:3000` (flips existing hermes desktop behavior; changelog entry), `--port 3000:3000` is the documented LAN opt-out
- [ ] Phase 2 — file upstream issue asking for a `--host`/`FREEHAND_WEB_HOST` bind option for container use

## Verdict

**Viable — recommend building.** Every harness-side contract (headless prompt, model override, env-file auth, single persistence root, context files, local-mode seeding, skills) has a direct, low-friction counterpart in FreeHand, and the riskiest unknowns (headless blocking, trust prompts, installability on our stack) were probed live and came back clean. The Dockerfile is the simplest of the three agent variants. The main costs are upstream alpha churn and waiting out the cooldown on the security-fix release.
