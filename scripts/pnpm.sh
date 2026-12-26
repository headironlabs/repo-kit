#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "${script_dir}/.." && pwd -P)"

if [[ -f "${root}/src/deps/cli.ts" ]]; then
  exec node "${root}/src/deps/cli.ts" pnpm exec -- "$@"
fi
if [[ -f "${root}/dist/deps/cli.js" ]]; then
  exec node "${root}/dist/deps/cli.js" pnpm exec -- "$@"
fi
printf 'Missing repo-kit deps CLI entrypoint under %s\n' "$root" >&2
exit 1
