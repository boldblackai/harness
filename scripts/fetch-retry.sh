#!/usr/bin/env bash
# fetch_retry OUT URL [curl args | --auth-header-file PATH] — bounded retry
# with backoff, fail-closed.
#
# Single retry implementation for every network fetch in the image build's
# verify chains (Dockerfile.hermes). Transient failures — HTTP 403/429/5xx
# and transport errors (curl exit 7/28/56) — retry with bounded exponential
# backoff; Retry-After (delta-seconds) and X-RateLimit-Reset (epoch-seconds;
# GitHub primary rate limits answer 403 with no Retry-After) govern the sleep
# when present, bounded by MAX_SLEEP.
#
# --auth-header-file PATH: when the file exists, is readable, and holds a
# non-blank token, adds `Authorization: Bearer *** to the request. GitHub's
# REST API allows 5,000 req/h per token against 60 req/h per IP
# unauthenticated — and Actions runners share Azure IPs, so the per-IP
# bucket is routinely spent by other tenants' traffic (#236: the 403
# outlives any bounded retry, which cannot ride out an hourly window). The
# token is read INSIDE this script, which runs without xtrace, so the value
# never crosses a set -x line in the caller's build log; the caller's traced
# command line carries only the file path. An absent file degrades to
# unauthenticated (local builds mount no secret); a present but unreadable
# file fails loud instead of silently degrading.
#
# Redirects are followed (-L, bounded) and the final post-redirect status is
# classified. Non-transient failures (other 4xx, other curl exits) fail
# immediately so a bad digest never sits through retries. Persistent failure
# exits non-zero after the bound: verification stays fail-closed.
set -u
OUT="$1"
URL="$2"
shift 2
# Split caller args: --auth-header-file is consumed by this script; the rest
# pass through to curl in their original order.
CURL_ARGS=()
AUTH_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --auth-header-file)
      if [ "$#" -lt 2 ]; then
        echo "fetch_retry: --auth-header-file requires a value" >&2
        exit 1
      fi
      AUTH_FILE="$2"
      shift 2
      ;;
    *)
      CURL_ARGS+=("$1")
      shift
      ;;
  esac
done
AUTH_ARGS=()
if [ -n "$AUTH_FILE" ]; then
  if [ ! -e "$AUTH_FILE" ]; then
    : # secret not mounted — local build; stay unauthenticated
  elif [ ! -r "$AUTH_FILE" ]; then
    echo "fetch_retry: auth file exists but is unreadable: $AUTH_FILE" >&2
    exit 1
  else
    AUTH_TOKEN="$(tr -d '[:space:]' < "$AUTH_FILE")"
    if [ -n "$AUTH_TOKEN" ]; then
      AUTH_ARGS=(-H "Authorization: Bearer $AUTH_TOKEN")
    fi
  fi
fi
MAX_ATTEMPTS=5
MAX_SLEEP=60
DEADLINE=$(( $(date +%s) + 300 ))
attempt=1
while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  HDRS=$(mktemp)
  # Curl semantics: the FIRST -o wins for a single transfer and scalar options
  # are last-wins — so the fixed output path (and the helper's own additive
  # auth -H) go before the caller's args, and the fixed bounds (status
  # capture, timeouts, redirect policy) go after them. Caller args can add
  # options (e.g. -H) but cannot override the fetch contract.
  CODE=$(curl -sS -o "$OUT.tmp" ${AUTH_ARGS[@]+"${AUTH_ARGS[@]}"} \
        ${CURL_ARGS[@]+"${CURL_ARGS[@]}"} -D "$HDRS" -w "%{http_code}" \
        --connect-timeout 10 --max-time 60 --max-redirs 10 -L "$URL" 2>/dev/null)
  RC=$?
  RA=$(sed -n 's/^[Rr]etry-[Aa]fter: *\([0-9][0-9]*\).*/\1/p' "$HDRS" | tail -1)
  XRLR=$(sed -n 's/^[Xx]-[Rr]ate[Ll]imit-[Rr]eset: *\([0-9][0-9]*\).*/\1/p' "$HDRS" | tail -1)
  rm -f "$HDRS"
  if [ "$RC" -eq 0 ] && [ "$CODE" -ge 200 ] && [ "$CODE" -lt 300 ]; then
    # mv -T: strict target semantics — a non-file at OUT is a failed promote,
    # never a silent move-into-directory that would report success.
    if mv -T "$OUT.tmp" "$OUT"; then
      exit 0
    fi
    echo "fetch_retry: failed to promote $OUT.tmp to $OUT" >&2
    rm -f "$OUT.tmp"
    exit 1
  fi
  TRANSIENT=0
  case "$RC" in 7|28|56) TRANSIENT=1 ;; esac
  case "$CODE" in 403|429|5??) TRANSIENT=1 ;; esac
  if [ "$TRANSIENT" -ne 1 ]; then
    echo "fetch_retry: non-transient failure rc=$RC code=$CODE url=$URL" >&2
    rm -f "$OUT.tmp"
    exit 1
  fi
  if [ "$attempt" -eq "$MAX_ATTEMPTS" ]; then
    break
  fi
  NOW=$(date +%s)
  SLEEP=0
  if [ -n "$RA" ] && [ "$RA" -le "$MAX_SLEEP" ]; then
    SLEEP=$RA
  elif [ -n "$XRLR" ]; then
    # Primary rate limit: sleep to just past the reset epoch when it lands
    # within the sleep bound; beyond it, fall through to bounded backoff.
    XRLR_SLEEP=$(( XRLR - NOW + 1 ))
    if [ "$XRLR_SLEEP" -gt 0 ] && [ "$XRLR_SLEEP" -le "$MAX_SLEEP" ]; then
      SLEEP=$XRLR_SLEEP
    fi
  fi
  if [ "$SLEEP" -eq 0 ]; then
    SLEEP=$(( 4 << (attempt - 1) ))
    [ "$SLEEP" -gt "$MAX_SLEEP" ] && SLEEP=$MAX_SLEEP
  fi
  if [ $(( NOW + SLEEP )) -ge "$DEADLINE" ]; then
    echo "fetch_retry: total budget exhausted rc=$RC code=$CODE" >&2
    rm -f "$OUT.tmp"
    exit 1
  fi
  sleep "$SLEEP"
  attempt=$(( attempt + 1 ))
done
echo "fetch_retry: giving up after $MAX_ATTEMPTS attempts code=$CODE url=$URL" >&2
rm -f "$OUT.tmp"
exit 1
