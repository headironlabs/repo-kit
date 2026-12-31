# @headironlabs/repo-kit

`@headironlabs/repo-kit` (`0.2.0`) is a domain-neutral, deterministic engineering guardrails and review-admission engine targeting Node.js `>=26 <27`.

- Staged to the npm registry via GitHub Actions OIDC Trusted Publishing (`npm stage publish --provenance`, finalized by maintainer 2FA approval), with matching GitHub Release `.tgz` and `.tgz.sha256` assets verified by SHA-512 lockfile integrity.
- Licensed under the [MIT License](LICENSE).

## Subsystems

1. **Configuration & Node.js runtime enforcement** (`.`, `./check-node`, `./config`, `./config-loader`) — `.tool-versions` major-version check, `defineRepoKitConfig` schema validator, and pure-AST static workspace configuration loader (`loadRepoKitConfig`, `readStaticRepoKitConfig`).
2. **Managed binary dependencies** (`./deps`) — dual SHA-256 pinned installer and runner for `pnpm`, `gitleaks`, `actionlint`, `zizmor`, `shellcheck`, and `lychee`.
3. **Deterministic guardrails** (`./guardrails`) — source scanners, monotonic baseline ratchets, line-length advisories and hard ceilings, identifier naming, Rust layout and crate-graph checks, PostgreSQL DDL/grant checks, OpenAPI 3.0/3.1 RESTful contract checks, and tracked-file execution.
4. **Declarative executor freeze** (`./executor-freeze`) — standalone static validator for frozen executor paths, package manifests, transitive import closures, workflow `run:` templates, triggers, and privileged secrets, with no shell or CLI simulator.
5. **Review approval & primitives** (`./review-approval`, `./review-approval/primitives`) — pull-request eligibility evaluation, scoped GitHub App installation tokens, provider evidence verification, approval-intent receipts, and workflow dispatch/execution.
6. **PostgreSQL test fixture** (`./postgres-fixture`) — isolated, non-root PostgreSQL 18 ephemeral test cluster fixture (Unix socket or loopback) with stale-owner cleanup.

> Version `0.2.0` keeps `postgres-fixture` isolated on its own subpath and does not include `--print-closure` or `deriveExecutorFreezePaths`.

## Subpath Exports

| Subpath                        | Purpose                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `.`                            | Node.js version helpers, `defineRepoKitConfig` and configuration types, and static configuration loaders                              |
| `./check-node`                 | `.tool-versions` Node.js major-version enforcement                                                                                    |
| `./config`                     | `defineRepoKitConfig` validator and `RepoKitConfig` TypeScript types                                                                  |
| `./config-loader`              | Safe pure-AST workspace configuration loader (`loadRepoKitConfig`, `readStaticRepoKitConfig`, `readStaticRepoKitConfigWithSpans`)     |
| `./deps`                       | Pinned managed binary release catalog, cache-root resolution, install locking, and verification runner                                |
| `./guardrails`                 | File/function line limits, ratchets, naming, Rust layout/crate DAG, SQL, OpenAPI 3.0/3.1, and tracked-file guardrail runner           |
| `./postgres-fixture`           | Ephemeral non-root PostgreSQL 18 fixture lifecycle, binary trust checks, and stale-directory cleanup                                  |
| `./executor-freeze`            | Declarative executor-freeze policy, manifest checks, workflow secret/trigger policy, and transitive closure validator                 |
| `./review-approval`            | Full review-admission evaluator, approval-intent receipts, workflow dispatcher/runner, `EvaluationHooks`, and `executor-freeze` types |
| `./review-approval/primitives` | Lightweight primitives: App JWT, installation tokens, HTTP client, CI verification, provider evidence, thread policy, and redaction   |

## Command-Line Tools

| Binary                           | Entrypoint                                 | Purpose                                                                            |
| -------------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `repo-kit-check-node`            | `./dist/check-node.js`                     | Enforce the `.tool-versions` Node.js major version                                 |
| `repo-kit-dep`                   | `./dist/deps/cli.js`                       | Verify, install, and execute pinned managed binaries                               |
| `repo-kit-guardrails`            | `./dist/guardrails/cli.js`                 | Run configured repository guardrails against tracked files                         |
| `repo-kit-check-executor-freeze` | `./dist/executor-freeze/cli.js`            | Validate executor-freeze policy, manifests, workflows, and transitive import graph |
| `repo-kit-approve-pr`            | `./dist/review-approval/approve-pr-cli.js` | Dispatch and verify the review-approval workflow for an eligible pull request      |

## Key `0.2.0` Capabilities

### Guardrails

- **Soft advisories vs. hard ceilings**: `limits.warnFileLines` and `limits.warnFunctionLines` emit soft cohesion advisories independently of `limits.maxFileLines` (default `500`) and `limits.maxFunctionLines` (default `150`).
- **Test-suite container exemption**: `describe` and `suite` callback containers (including `.only`, `.skip`, `.todo`, and `.concurrent` modifiers) are exempt from function-length checks while individual test callbacks remain checked.
- **Declarative scope configuration**: Configure `scanRoots`, `excludePaths`, `binaryAssetPaths`, and SQL `runtimeGrantees` alongside `allowedSchemas`, `enforcePluralTableNames`, `forbidBooleanColumnPrefixes`, and `enforceLockOrderBy`.
- **Naming, Rust, and OpenAPI checks**: Enforce banned/extra identifier tokens, forbidden repository terms, Rust module layout and crate dependency allowlists, monotonic baseline ratchets, and OpenAPI 3.0/3.1 RESTful conventions.

### Managed Binary Tools

The catalog pins both archive SHA-256 and extracted binary SHA-256 checksums for:

- `pnpm` (`12.25.1`)
- `gitleaks` (`8.30.1`)
- `actionlint` (`1.7.12`)
- `zizmor` (`1.33.1`)
- `shellcheck` (`0.12.0`)
- `lychee` (`0.24.2`)

Cache resolution uses `REPO_KIT_WORKSPACE_ROOT` (defaulting to `process.cwd()`) and `REPO_KIT_TOOLS_CACHE_ROOT` (defaulting to `.cache/repo-kit-tools` inside the workspace). Linked Git worktrees reuse verified binaries copied from the main worktree's `.cache/repo-kit-tools` directory. Installs reject symlinks, refuse locations under `target/` or `node_modules/`, and enforce `O_NOFOLLOW` regular-file I/O.

### Declarative Executor Freeze

`src/executor-freeze/` is a standalone, declarative validator with a strict unidirectional module boundary — it does not import from `review-approval` or any workflow-runner, eligibility, or provider modules, and contains no shell or CLI simulator.

- **Entrypoint classification**: Declare `entrypointSeeds` and `entrypointPolicy` entries as either `frozen-executor` or `reviewed-check` (with a required `reason`). Frozen modules cannot transitively import `reviewed-check` paths, and `entrypointSeeds`/`exactFiles` cannot conflict with `reviewed-check` entries.
- **Dual-mode config and manifest freezing**: Supports `directory-lock` and `entrypoint-closure` modes, freezing `package.json` metadata (`DEFAULT_FROZEN_PACKAGE_JSON_FIELDS`), rejecting forbidden lifecycle scripts (`DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS`), covering `frozenWorkspaceManifests`, and protecting tool, linter, and build configuration files (such as `tsconfig.*`, `prettier.config.*`, `markdownlint*`, `eslint.config.*`, `zizmor.*`, `lychee.*`, `gitleaks.toml`, `.npmrc`, `.shellcheckrc`, and Cargo/Rust configs).
- **Strict shebang and shadow checks**: Configured non-JS/TS `frozen-executor` or `entrypointSeeds` entrypoints must start with a strict argument-free Node.js shebang. Transitive import resolution checks absent Node.js/TypeScript substitution-shadow candidates so unfrozen files cannot hijack resolved modules.
- **Closed canonical workflow `run:` templates**: Workflow and composite-action steps must match one of the canonical forms:
  - `node <script>`
  - `node "${{ github.action_path }}/<script>"` (or unquoted inside local composite actions)
  - `node --run=<script>` or `node --run <script>`
  - `bash <prefix>/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` or `bash <prefix>/pnpm.sh run <script>` — permitted only when `hasZeroMutableCodeDirectories` evaluates to `true` (`directory-lock` mode with all allowed subdirectory roots under frozen prefixes and all allowed root files frozen or markdown/text/`LICENSE`/`NOTICE`) and `package.json` is frozen.
- **Workflow triggers and secrets**: Restricts workflows to `pull_request` or `workflow_call` unless declared in `nonPullRequestWorkflows` (with trusted `push` triggers limited to exact non-glob branch names). `privilegedWorkflowSecrets` allows only named secrets on jobs bound to a static GitHub environment, rejecting `secrets: inherit`, dynamic secret expressions, reusable-workflow secret forwarding, and untrusted triggers.

### Review Approval and Primitives

- **Layered imports**: Consumers that only need authorization, verification, or GitHub client building blocks can import from `@headironlabs/repo-kit/review-approval/primitives` without pulling in the workflow runner or executor-freeze engine.
- **Scoped installation tokens**: `InstallationTokenPermissions` supports minimal `pullRequests` and optional `contents` repository scopes (`"read"` or `"write"`), verified against the minted response and revoked on mismatch.
- **Evaluation hooks**: `EvaluationHooks` supports `customExecutorVerifier`, `replaceBuiltInExecutorFreeze`, and `customCiVerifier` extensions.
- **Four-mode approval flow**: `ApprovalMode` supports `"verify"`, `"intent"`, `"approve"`, and `"invalidate"`. Signed-off intent receipts are serialized and verified via `approval-intent` helpers; invalidation mode supports `withdrawBotApprovals` (default enabled) to dismiss stale bot approvals.
- **Provider verification**: Includes `verifyCubicReviewPublication` for Cubic publication checks and `sameHeadCodeDisposed` acceptance for Codex code reviews whose findings on the current head are disposed with zero unresolved threads and no security-review findings on that head.
- **Promotion provenance**: `targetBranches[].allowedHeads` supports `{ kind: "promotion", prefix, sourceBranch }` for signed two-parent merge commits whose parents match the live target and source branch tips and whose Git tree matches the source branch tip exactly, keeping `strict: true` merge-only target branches compatible with `squash`-only source branches. Configured promotion prefixes are automatically reserved against `non-protected` rules.

## PostgreSQL Fixture Prerequisites

- `resolvePostgresBinaries` and `startPostgresFixture` validate the full `realpath` ancestor directory chain to `/` for `binDir`, sibling `lib`, symlinked library targets' parent directories, and each resolved executable's parent directory (`postgres`, `initdb`, `pg_ctl`, `psql`). Every directory must be a non-symlink directory owned by `root` (`uid 0`) or the current POSIX `uid` without group or world write bits (`0o022`), except non-leaf sticky `root` directories (`0:0` with `0o1000`, such as `/tmp` or `/private/tmp`).
- `startPostgresFixture` and `cleanupStaleFixtureDirs` enforce the same chain on `baseDir`, also permitting a sticky `root` leaf directory such as `/tmp`.
- When staging binaries under `/opt` or custom prefixes in container or runner images, preserve `0:0` `0755` on ancestor directories rather than leaking host build-user UIDs or `0775` umasks.

## Local Verification

```sh
bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
umask 022 && bash scripts/pnpm.sh run check:preflight
```

`check:preflight` executes `check:node`, `check:typecheck`, `check:build`, `test`, `check:format`, `check:docs`, `check:security`, `check:guardrails`, and `check:executor-freeze`.
