# Repository Guidelines (`@headironlabs/repo-kit`)

Delta-only repository contract for **@headironlabs/repo-kit** (`headironlabs/repo-kit`). Write all code, identifiers, comments, tests, commits, pull request bodies, and documentation in English.

## 1. Scope & Domain Neutrality

- **Domain-neutral engine only**: Never hardcode consumer repository names, organization IDs, or product/domain terminology inside source files, scripts, reusable workflows, or test fixtures. Use generic fictional names (such as `acme/ledger`) in tests. Repository-local self-hosting files (`package.json` `repository` metadata, `repo-kit.config.ts`, `.github/workflows/review-approval.yml`, and `.github/workflows/release.yml`) may bind this repository's own `headironlabs/repo-kit` / `Wardiron` identity, `run-name`, and GitHub Actions `vars.WARDIRON_CLIENT_ID` / `secrets.WARDIRON_PRIVATE_KEY` names required by the dispatcher contract.
- **Distribution model**: Stage precompiled ESM `dist/*.js` and `dist/*.d.ts` artifacts to the npm registry via GitHub Actions OIDC Trusted Publishing (`npm stage publish --provenance`, finalized by maintainer 2FA approval) alongside matching GitHub Release `.tgz` and `.tgz.sha256` assets locked by consumer `pnpm-lock.yaml` SHA-512 integrity. Do not require runtime TypeScript stripping inside consumer `node_modules/`.
- **Minimal dependencies**: Keep runtime dependencies strictly minimal and exact-pinned.

## 2. Code Invariants

- **Naming**: Write whole-word identifiers. Never use `admin`, `auth`, or `db` abbreviations in identifiers, filenames, script names, or JSON keys.
- **Size caps**: Source files use a `500`-line soft cohesion advisory and an `800`-line monolith hard ceiling; functions use a `150`-line soft cohesion advisory and a `220`-line monolith hard ceiling (`includeTestsInFileSize: false`, and `describe`/`suite` test-suite container callbacks are exempt when test files are scanned). Never abbreviate identifiers or shatter a single cohesive module into leaky fragments merely to chase line counts.
- **Supply-chain hardening**: Managed binaries (`pnpm`, `gitleaks`, `actionlint`, `zizmor`, `shellcheck`, `lychee`) verify both archive SHA-256 and binary SHA-256, reject symlinks, refuse installs under `target/` or `node_modules/`, and enforce `O_NOFOLLOW` regular-file I/O.
- **Consumer workspace isolation**: Default caches and lock directories resolve from the consumer workspace root (`REPO_KIT_WORKSPACE_ROOT` or `process.cwd()`), never from inside the installed package directory.

## 3. Verification & Delivery

- **Local gate (Node 26)**: Run `bash scripts/pnpm.sh run check:preflight` before pushing or opening a pull request. It executes `check:node`, `check:typecheck`, `check:build`, `test`, `check:format`, `check:docs`, `check:security`, `check:guardrails`, and `check:executor-freeze`.
- **Branch rules**: `dev` uses Draft-first review convergence, `Foundation & Docs` CI (`strict: false`), and squash-only merges. `main` uses merge-only (`strict: true`) from signed two-parent tree-identical `release/promote-<version>` branches created on top of `main` from `dev`.
