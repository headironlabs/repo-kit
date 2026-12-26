# @headironlabs/repo-kit

Domain-neutral deterministic engineering guardrails and review-admission engine.

- Distributed via pinned GitHub Release `.tgz` tarballs with lockfile SHA-512 integrity verification.
- Licensed under the [MIT License](LICENSE).

## Exports

- `@headironlabs/repo-kit` — Node version helpers
- `@headironlabs/repo-kit/check-node` — `.tool-versions` Node.js version enforcement
- `@headironlabs/repo-kit/deps` — pinned managed binary release catalog and atomic install lock

## Local Verification

```sh
pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
node --run check:preflight
```
