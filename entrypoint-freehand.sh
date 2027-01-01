#!/bin/bash
set -e

# Shared env setup (routes git's global config into persisted ~/.config).
# Every path below defaults to its production location; the HARNESS_*
# overrides exist only so tests/e2e/freehand-entrypoint.test.mjs can run
# this script against a scratch tree — production never sets them.
# shellcheck disable=SC1090,SC1091
. "${HARNESS_SETUP_ENV:-/etc/harness/setup-env.sh}"

FREEHAND_HOME="${HARNESS_FREEHAND_HOME:-/home/harness/.freehand}"
CONFIG="$FREEHAND_HOME/config.json"
LOCAL_SEED="${HARNESS_FREEHAND_LOCAL_SEED:-/etc/harness/freehand-local.json}"
SERVICES_FILE="${HARNESS_FREEHAND_SERVICES:-/etc/harness/freehand-services.json}"
SKILLS_SRC="${HARNESS_AGENTS_SKILLS_SRC:-/home/harness/.agents/skills}"

# 0700 — freehand's own posture for its credentials home (#412): a fresh or
# ephemeral home must not be world-readable just because the entrypoint
# created it first. -m applies only to dirs created here; a mounted
# persistence root keeps whatever mode the host gave it.
# shellcheck disable=SC2174  # parent dirs always pre-exist in the image; -p is only for idempotency
mkdir -p -m 0700 "$FREEHAND_HOME"

# Personal-skills bridge: harness mounts the host user's skills at
# ~/.agents/skills, but freehand looks for personal skills at
# ~/.freehand/skills (it only reads .agents/skills as a *project* directory
# of a trusted folder). Symlink the mount in when it exists so
# `freehand skills` sees the user's global skills. A pre-existing real
# ~/.freehand/skills (the user's own) is never clobbered; -sfn also
# replaces a dangling symlink left behind by a --no-skills run.
# Project skills (.agents/skills in the mounted workspace) are read
# natively once the folder is trusted.
if [ -d "$SKILLS_SRC" ] && [ ! -d "$FREEHAND_HOME/skills" ]; then
	ln -sfn "$SKILLS_SRC" "$FREEHAND_HOME/skills"
fi

# Cross-agent key aliases so one single-provider env file works for every
# adapter (GLM_API_KEY is hermes' Z.AI name, GOOGLE_API_KEY its Gemini
# name; freehand's presets read ZAI_API_KEY / GEMINI_API_KEY). These run
# on EVERY run, cloud or local, not only when seeding: a persisted
# config.json names api_key_env ZAI_API_KEY, and it must keep resolving
# even under `-e --local` (where a cloud-seeded config survives — this
# entrypoint never rewrites one). The guards make them no-ops in
# genuine local mode (no provider keys, LM Studio config).
if [ -n "${GLM_API_KEY:-}" ] && [ -z "${ZAI_API_KEY:-}" ]; then
	export ZAI_API_KEY="${GLM_API_KEY}"
fi
if [ -n "${GOOGLE_API_KEY:-}" ] && [ -z "${GEMINI_API_KEY:-}" ]; then
	export GEMINI_API_KEY="${GOOGLE_API_KEY}"
fi

# First-run config seeding only. freehand never overwrites its own
# config.json (an invalid file is a hard startup error, never replaced by
# defaults), and neither do we: once the file exists it belongs to the user.
if [ -n "${HARNESS_CLOUD_MODE:-}" ]; then
	# Cloud mode: credentials come from the env file. freehand speaks four
	# protocols and ships named service presets (openrouter, zai, gemini,
	# deepseek, kimi, qwen, zhipu, minimax, xai, groq, mistral, bedrock,
	# azure, ...) whose api_base/api_key_env live in its source (session.py
	# SERVICES). `freehand login <service>` applies them interactively, but
	# the env-file flow has no login, so the entrypoint seeds the flat
	# session-default keys itself for the services harness documents across
	# its agents. Seed only while no config exists — or while the only
	# config is our own untouched local seed (byte-identical: a local-mode
	# run wrote it, the user never edited it), so a local->cloud switch
	# works without clobbering genuine edits.
	if [ ! -f "$CONFIG" ] || cmp -s "$CONFIG" "$LOCAL_SEED"; then
		# freehand's own preset values, flattened to the session-default
		# keys config.json documents. A preset model is included so a
		# zero-config run has a valid default; -m still overrides it.
		# The values are not hardcoded here: the image build generates
		# $SERVICES_FILE from the installed package's SERVICES table, so
		# they exist in exactly one place and a freehand-ai bump that
		# changes a preset regenerates the file instead of drifting from
		# a frozen copy. A missing file or entry hard-errors: seeding
		# happens only right before a config this entrypoint never
		# rewrites is created, and a wrong-or-empty seed would brick it.
		# `freehand login <service>` applies them interactively, but the
		# env-file flow has no login, so the entrypoint seeds the flat
		# session-default keys itself for the services harness documents
		# across its agents. Seed only while no config exists — or while
		# the only config is our own untouched local seed
		# (byte-identical: a local-mode run wrote it, the user never
		# edited it), so a local->cloud switch works without clobbering
		# genuine edits.
		service_seed() {
			local seed
			if command -v jq >/dev/null 2>&1; then
				seed=$(jq -ec --arg name "$1" '.[$name]' "$SERVICES_FILE" 2>/dev/null)
			else
				seed=$(node -e 'process.stdout.write(JSON.stringify(require(process.argv[1])[process.argv[2]]))' "$SERVICES_FILE" "$1" 2>/dev/null)
			fi || {
				echo "harness: no '$1' preset in $SERVICES_FILE (generated at image build from freehand's SERVICES table)" >&2
				return 1
			}
			printf '%s' "$seed"
		}
		# FREEHAND_PROVIDER (a protocol or one of the seeded services) wins;
		# otherwise the first service key present in the env file, in a
		# fixed order — an OPENAI key selects the default provider, and a
		# single-provider env file (the recommendation anyway) is always
		# unambiguous.
		seed=""
		case "${FREEHAND_PROVIDER:-}" in
			openrouter|zai|gemini)
				seed=$(service_seed "${FREEHAND_PROVIDER}")
				;;
			"")
				if [ -n "${OPENAI_API_KEY:-}" ]; then
					# The default (openai-responses) reads OPENAI_API_KEY.
					# Seeded explicitly — not just on a fresh home — so a
					# prior local-mode run's LM Studio seed is replaced
					# too: the same local->cloud switch the services
					# below get.
					seed=$(service_seed openai)
				elif [ -n "${ANTHROPIC_API_KEY:-}" ]; then
					seed=$(service_seed anthropic)
				elif [ -n "${OPENROUTER_API_KEY:-}" ]; then
					seed=$(service_seed openrouter)
				elif [ -n "${ZAI_API_KEY:-}" ]; then
					seed=$(service_seed zai)
				elif [ -n "${GEMINI_API_KEY:-}" ]; then
					seed=$(service_seed gemini)
				fi
				;;
			openai-responses|openai-chat|anthropic|copilot)
				# A raw protocol name: passed straight through. The pattern is
				# exhaustive on freehand's protocols so a typo or a bare service
				# name (deepseek, openai, ... are `login` targets, not provider
				# values) can never reach config.json: freehand hard-errors on
				# an unknown provider at every startup, and this entrypoint
				# never rewrites an existing config.
				seed=$(printf '{"provider": "%s"}' "${FREEHAND_PROVIDER}")
				;;
			*)
				echo "harness: FREEHAND_PROVIDER='${FREEHAND_PROVIDER}' is neither a freehand protocol (openai-responses, openai-chat, anthropic, copilot) nor a seeded service (openrouter, zai, gemini); refusing to write it to config.json" >&2
				exit 1
				;;
		esac
		if [ -n "$seed" ]; then
			printf '%s\n' "$seed" >"$CONFIG"
		fi
	fi
elif [ ! -f "$CONFIG" ]; then
	# Local mode: LM Studio via the OpenAI-compatible Chat Completions
	# provider, no key — freehand's own LM Studio preset shape, pointed at
	# the host.
	cp "$LOCAL_SEED" "$CONFIG"
fi

# No self-update suppression needed (#100): freehand has no startup
# version check; `freehand update` is a manual subcommand that fails
# harmlessly against the root-owned /opt/freehand venv.

if [ "${HARNESS_DESKTOP:-}" = 1 ] && [ "${HARNESS_DESKTOP_SERVE_ONLY:-}" = 1 ]; then
	port="${HARNESS_DESKTOP_HOST_PORT:-3000}"
	web_log=$(mktemp)
	freehand web --port 3000 >"$web_log" 2>&1 &
	web_pid=$!
	socat "TCP-LISTEN:3000,bind=0.0.0.0,reuseaddr,fork" "TCP:127.0.0.1:3000" &
	socat_pid=$!
	# shellcheck disable=SC2317,SC2034
	# shellcheck disable=SC2329  # invoked indirectly by the EXIT/INT/TERM trap
	cleanup() {
		trap - EXIT INT TERM
		kill "$socat_pid" "$web_pid" 2>/dev/null || true
		wait "$socat_pid" "$web_pid" 2>/dev/null || true
		rm -f "$web_log"
	}
	trap cleanup EXIT INT TERM
	(
		while [ ! -s "$web_log" ]; do sleep 0.2; done
		grep -Eo 'https?://[^[:space:]]+' "$web_log" | head -n 1 | sed "s/localhost:[0-9][0-9]*/localhost:${port}/" | while IFS= read -r url; do
			[ -n "$url" ] && echo "Freehand sign-in: $url"
		done
	) &
	wait "$web_pid"
	exit $?
fi

exec "$@"
