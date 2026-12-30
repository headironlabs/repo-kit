# @headironlabs/repo-kit

Domain-neutral deterministic engineering guardrails and review-admission engine.

- Staged to the npm registry via GitHub Actions OIDC Trusted Publishing (`npm stage publish --provenance`, finalized by maintainer 2FA approval), with matching GitHub Release `.tgz` and `.tgz.sha256` assets verified by SHA-512 lockfile integrity.
- Licensed under the [MIT License](LICENSE).

## Exports

- `@headironlabs/repo-kit` — Node version helpers and typed configuration schema
- `@headironlabs/repo-kit/check-node` — `.tool-versions` Node.js version enforcement
- `@headironlabs/repo-kit/config` — `defineRepoKitConfig` validator and `RepoKitConfig` types
- `@headironlabs/repo-kit/config-loader` — safe workspace configuration loader (`loadRepoKitConfig`)
- `@headironlabs/repo-kit/deps` — pinned managed binary release catalog and installer (`pnpm`, `gitleaks`, `actionlint`, `zizmor`, `shellcheck`, `lychee`)
- `@headironlabs/repo-kit/guardrails` — Rust/source scanners, monotonic baseline ratchet engine, file-size/function-length limits, identifier naming, Rust layout/crate DAG checks, PostgreSQL DDL/grant checks, OpenAPI 3.0/3.1 RESTful contract and role-typed naming checks, and tracked-file runner
- `@headironlabs/repo-kit/postgres-fixture` — isolated, non-root PostgreSQL 18 ephemeral test cluster fixture (Unix socket / loopback) with stale-owner cleanup
- `@headironlabs/repo-kit/review-approval` — eligibility evaluator, GitHub App credential minting, static configuration reader, executor-freeze validator, and workflow dispatch/runner engine

## Command-Line Tools

- `repo-kit-check-node` — enforce the `.tool-versions` Node.js major version
- `repo-kit-dep` — verify and execute pinned managed binaries
- `repo-kit-guardrails` — run repository guardrails against tracked files
- `repo-kit-check-executor-freeze` — validate executor-freeze policy, workflows, manifests, and transitive imports
- `repo-kit-approve-pr` — dispatch and verify the review-approval workflow for an eligible pull request

## Local Verification

```sh
bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
bash scripts/pnpm.sh run check:preflight
```

`check:preflight` runs `check:node`, `check:typecheck`, `check:build`, `test`, `check:format`, `check:docs`, `check:security`, `check:guardrails`, and `check:executor-freeze`.
