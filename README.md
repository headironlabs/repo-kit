# @headironlabs/repo-kit

Domain-neutral deterministic engineering guardrails and review-admission engine.

- Distributed via pinned GitHub Release `.tgz` tarballs with lockfile SHA-512 integrity verification.
- Licensed under the [MIT License](LICENSE).

## Exports

- `@headironlabs/repo-kit` — Node version helpers and typed configuration schema
- `@headironlabs/repo-kit/check-node` — `.tool-versions` Node.js version enforcement
- `@headironlabs/repo-kit/config` — `defineRepoKitConfig` validator and `RepoKitConfig` types
- `@headironlabs/repo-kit/deps` — pinned managed binary release catalog and installer (`pnpm`, `gitleaks`, `actionlint`, `zizmor`, `shellcheck`, `lychee`)
- `@headironlabs/repo-kit/guardrails` — Rust/source scanners, monotonic baseline ratchet engine, file-size/function-length limits, identifier naming, Rust layout/crate DAG checks, PostgreSQL DDL/grant checks, OpenAPI 3.0/3.1 RESTful contract and role-typed naming checks, and tracked-file runner
- `@headironlabs/repo-kit/postgres-fixture` — isolated, non-root PostgreSQL 18 ephemeral test cluster fixture (Unix socket / loopback) with stale-owner cleanup

## Local Verification

```sh
bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
bash scripts/pnpm.sh run check:preflight
```
