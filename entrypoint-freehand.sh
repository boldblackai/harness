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

# First-run config seeding only. freehand never overwrites its own
# config.json (an invalid file is a hard startup error, never replaced by
# defaults), and neither do we: once the file exists it belongs to the user.
if [ -n "${HARNESS_CLOUD_MODE:-}" ]; then
	# Cross-agent key aliases so one single-provider env file works for
	# every adapter (GLM_API_KEY is hermes' Z.AI name, GOOGLE_API_KEY its
	# Gemini name; freehand's presets read ZAI_API_KEY / GEMINI_API_KEY).
	# These run on EVERY cloud run, not only when seeding: a persisted
	# config.json names api_key_env ZAI_API_KEY, and the variable has to
	# exist on every later run too.
	if [ -n "${GLM_API_KEY:-}" ] && [ -z "${ZAI_API_KEY:-}" ]; then
		export ZAI_API_KEY="${GLM_API_KEY}"
	fi
	if [ -n "${GOOGLE_API_KEY:-}" ] && [ -z "${GEMINI_API_KEY:-}" ]; then
		export GEMINI_API_KEY="${GOOGLE_API_KEY}"
	fi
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
		OPENROUTER_SEED='{"provider": "openai-chat", "api_base": "https://openrouter.ai/api/v1", "api_key_env": "OPENROUTER_API_KEY", "model": "anthropic/claude-opus-5.5"}'
		ZAI_SEED='{"provider": "openai-chat", "api_base": "https://api.z.ai/api/paas/v4", "api_key_env": "ZAI_API_KEY", "model": "glm-5.3"}'
		GEMINI_SEED='{"provider": "openai-chat", "api_base": "https://generativelanguage.googleapis.com/v1beta/openai", "api_key_env": "GEMINI_API_KEY", "model": "gemini-4-neon"}'
		# FREEHAND_PROVIDER (a protocol or one of the seeded services) wins;
		# otherwise the first service key present in the env file, in a
		# fixed order — an OPENAI key selects the default provider, and a
		# single-provider env file (the recommendation anyway) is always
		# unambiguous.
		seed=""
		case "${FREEHAND_PROVIDER:-}" in
			openrouter) seed="$OPENROUTER_SEED" ;;
			zai) seed="$ZAI_SEED" ;;
			gemini) seed="$GEMINI_SEED" ;;
			"")
				if [ -n "${OPENAI_API_KEY:-}" ]; then
					# The default (openai-responses) reads OPENAI_API_KEY. Seed
					# it explicitly — not just on a fresh home — so a prior
					# local-mode run's LM Studio seed is replaced too: the same
					# local->cloud switch the services below get.
					seed='{"provider": "openai-responses"}'
				elif [ -n "${ANTHROPIC_API_KEY:-}" ]; then
					seed='{"provider": "anthropic"}'
				elif [ -n "${OPENROUTER_API_KEY:-}" ]; then
					seed="$OPENROUTER_SEED"
				elif [ -n "${ZAI_API_KEY:-}" ]; then
					seed="$ZAI_SEED"
				elif [ -n "${GEMINI_API_KEY:-}" ]; then
					seed="$GEMINI_SEED"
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

exec "$@"
