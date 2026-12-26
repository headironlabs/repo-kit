# Repository Guidelines (`@headironlabs/repo-kit`)

Delta-only repository contract for **@headironlabs/repo-kit** (`headironlabs/repo-kit`). Write all code, identifiers, comments, tests, commits, pull request bodies, and documentation in English.

## 1. Scope & Domain Neutrality

- **Domain-neutral engine only**: Never hardcode consumer repository names, organization IDs, or product/domain terminology inside source files, scripts, workflows, or test fixtures. Use generic fictional names (such as `acme/ledger`) in tests.
- **Distribution model**: Ship precompiled ESM `dist/*.js` and `dist/*.d.ts` artifacts via GitHub Release `.tgz` tarballs locked by consumer `pnpm-lock.yaml` SHA-512 integrity. Do not require runtime TypeScript stripping inside consumer `node_modules/`.
- **Minimal dependencies**: Keep runtime dependencies strictly minimal and exact-pinned.

## 2. Code Invariants

- **Naming**: Write whole-word identifiers. Never use `admin`, `auth`, or `db` abbreviations in identifiers, filenames, script names, or JSON keys.
- **Size caps**: Source files, test files, scripts, and workflows must stay `<= 500` lines; TypeScript functions must stay `<= 150` lines.
- **Supply-chain hardening**: Managed binary release entries (`pnpm`, `gitleaks`, `actionlint`, `zizmor`, `shellcheck`, `lychee`) pin both archive SHA-256 and binary SHA-256 across Linux and macOS targets; installers reject symlinks and enforce atomic directory locking.

## 3. Verification & Delivery

- **Local gate (Node 26)**: Run `node --run check:preflight` before pushing or opening a pull request. It executes `check:node`, `check:typecheck`, `check:build`, `test`, `check:format`, and `check:docs`.
- **Branch rules**: `dev` uses Draft-first review convergence, `Foundation & Docs` CI (`strict: false`), and squash-only merges. `main` promotions originate from `dev` and use merge-only (`strict: true`).
