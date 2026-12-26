#!/usr/bin/env bash
# Download one public pinned release. Callers own checksum and installation.
set -euo pipefail
umask 077

if [[ $# -lt 2 || $# -gt 3 || $1 != https://* ]]; then
  echo 'Usage: bash download-release.sh HTTPS_URL NEW_OUTPUT [SECONDS<=120]' >&2
  exit 2
fi
url=$1
output=$2
budget=${3:-120}
if [[ ! $budget =~ ^[1-9][0-9]{0,2}$ ]] || (( budget > 120 )); then
  echo 'Invalid release download budget' >&2
  exit 2
fi
if [[ -e $output || -L $output ]]; then
  echo 'Release download destination already exists' >&2
  exit 1
fi
scratch_template="${output}.download.XXXXXXXX"
if [[ $scratch_template != /* ]]; then scratch_template="./$scratch_template"; fi
scratch=$(mktemp -d "$scratch_template")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
SECONDS=0

for attempt in 1 2 3; do
  remaining=$((budget - SECONDS))
  if (( remaining <= 0 )); then
    echo 'Release download budget exhausted' >&2
    exit 1
  fi
  rm -f -- "$scratch/body"
  code=0
  # Disable curlrc and curl's own retries: this loop owns the complete budget.
  status=$(curl --disable --fail --location --silent --show-error \
    --proto '=https' --proto-redir '=https' --retry 0 \
    --connect-timeout 10 --max-time "$remaining" \
    --output "$scratch/body" --write-out '%{http_code}' \
    "$url" 2>/dev/null) || code=$?
  if (( code == 0 )); then
    if (( SECONDS >= budget )); then
      echo 'Release download budget exhausted' >&2
      exit 1
    fi
    # link(2) fails atomically if destination already exists (including a directory) without following symlinks.
    node --input-type=module -e 'import { linkSync } from "node:fs"; linkSync(process.argv[1], process.argv[2]);' -- "$scratch/body" "$output"
    exit 0
  fi
  remaining=$((budget - SECONDS))
  [[ $status =~ ^[0-9]{3}$ ]] || status=000
  retry=false
  # DNS/connect, truncated/empty responses and send/receive failures are reads.
  # HTTP, certificate, local I/O and unknown errors remain terminal.
  case $code in
    5|6|7|18|28|52|55|56)
      if (( attempt < 3 && remaining > attempt )); then retry=true; fi
      ;;
  esac
  printf 'Release download: curl=%s http=%s attempt=%s/3 remaining_s=%s retry=%s\n' \
    "$code" "$status" "$attempt" "$remaining" "$retry" >&2
  if [[ $retry != true ]]; then exit "$code"; fi
  sleep "$attempt"
done
