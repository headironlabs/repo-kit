/**
 * Static Node 26 CLI flag classification sets for deterministic, zero-IO command analysis.
 * Never classify flags solely via process.allowedNodeEnvironmentFlags, which mixes
 * boolean switches, optional-equals flags, and value-taking options.
 *
 * Primary category sets (inline evaluation, preload, optional-equals, unsupported boolean,
 * unsupported value, boolean, and value) are pairwise disjoint. NODE_BOOLEAN_FLAGS is a
 * superset of NODE_INFO_ONLY_FLAGS. "--run" is intentionally omitted so callers handle
 * package script delegation explicitly before general flag classification.
 */

const expandFlagGroups = (groups: readonly string[]): ReadonlySet<string> =>
  new Set(groups.flatMap((group) => group.split(/\s+/).filter(Boolean)));

export const NODE_INFO_ONLY_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "-v --version -h --help --v8-options --completion-bash",
]);

export const NODE_PRELOAD_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "--import --require -r --loader --experimental-loader",
]);

export const NODE_INLINE_EVAL_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "-e --eval -p --print",
]);

export const NODE_OPTIONAL_EQUALS_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "--inspect --inspect-brk --inspect-wait --force-fips",
]);

export const NODE_BUILTIN_TEST_REPORTERS: ReadonlySet<string> = expandFlagGroups([
  "spec tap dot junit lcov",
]);

export const NODE_BUILTIN_BENCH_REPORTERS: ReadonlySet<string> = expandFlagGroups(["spec json"]);

export const NODE_UNSUPPORTED_VALUE_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "--config-file --experimental-config-file --experimental-package-map --vfs-load",
  "--snapshot-blob --build-sea --experimental-sea-config --build-snapshot-config",
]);

export const NODE_UNSUPPORTED_BOOLEAN_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "-i --interactive --entry-url --build-snapshot --experimental-default-config-file",
]);

export const NODE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  ...NODE_INFO_ONLY_FLAGS,
  ...expandFlagGroups([
    "--test --bench --check -c --warnings --no-warnings",
    "--strip-types --no-strip-types --experimental-strip-types --no-experimental-strip-types",
    "--experimental-transform-types --no-experimental-transform-types",
    "--experimental-detect-module --no-experimental-detect-module",
    "--experimental-require-module --no-experimental-require-module",
    "--require-module --no-require-module --experimental-websocket --no-experimental-websocket",
    "--experimental-wasm-modules --experimental-json-modules",
    "--experimental-addon-modules --no-experimental-addon-modules",
    "--experimental-ffi --no-experimental-ffi",
    "--experimental-global-navigator --no-experimental-global-navigator",
    "--experimental-import-text --no-experimental-import-text",
    "--experimental-inspector-network-resource --experimental-network-inspection",
    "--experimental-print-required-tla --no-experimental-print-required-tla",
    "--experimental-repl-await --no-experimental-repl-await",
    "--experimental-sqlite --no-experimental-sqlite --experimental-bench --no-experimental-bench",
    "--experimental-storage-inspection --experimental-stream-iter --no-experimental-stream-iter",
    "--experimental-strip-private-modules --no-experimental-strip-private-modules",
    "--experimental-test-coverage --experimental-test-module-mocks --experimental-test-snapshots",
    "--experimental-eventsource --no-experimental-eventsource --experimental-fetch",
    "--experimental-shadow-realm --experimental-vm-modules --no-experimental-vm-modules",
    "--experimental-vfs --no-experimental-vfs",
    "--experimental-web-worker --no-experimental-web-worker --experimental-worker-inspection",
    "--experimental-webstorage --no-experimental-webstorage --webstorage",
    "--experimental-import-meta-resolve --no-experimental-import-meta-resolve",
    "--preserve-symlinks --no-preserve-symlinks --preserve-symlinks-main --no-preserve-symlinks-main",
    "--frozen-intrinsics --no-frozen-intrinsics --disallow-code-generation-from-strings",
    "--permission --no-permission --permission-audit --no-permission-audit",
    "--allow-addons --no-allow-addons --allow-child-process --no-allow-child-process",
    "--allow-ffi --no-allow-ffi --allow-fs-vfs --no-allow-fs-vfs",
    "--allow-inspector --no-allow-inspector --allow-net --no-allow-net",
    "--allow-openssl-store --no-allow-openssl-store --allow-wasi --no-allow-wasi",
    "--allow-worker --no-allow-worker --no-addons",
    "--watch --no-watch --watch-preserve-output --no-watch-preserve-output",
    "--enable-source-maps --no-enable-source-maps --abort-on-uncaught-exception",
    "--enable-etw-stack-walking --enable-network-family-autoselection --no-network-family-autoselection",
    "--disable-wasm-trap-handler --no-disable-wasm-trap-handler",
    "--deprecation --no-deprecation --throw-deprecation --no-throw-deprecation",
    "--trace-deprecation --no-trace-deprecation --trace-warnings --no-trace-warnings",
    "--pending-deprecation --no-pending-deprecation --trace-exit --no-trace-exit",
    "--trace-promises --no-trace-promises --trace-sigint --no-trace-sigint",
    "--trace-sync-io --no-trace-sync-io --trace-tls --no-trace-tls",
    "--trace-uncaught --no-trace-uncaught --trace-env --no-trace-env",
    "--trace-env-js-stack --no-trace-env-js-stack",
    "--trace-env-native-stack --no-trace-env-native-stack --trace-events-enabled",
    "--track-heap-objects --no-track-heap-objects",
    "--zero-fill-buffers --no-zero-fill-buffers --use-openssl-ca --no-use-openssl-ca",
    "--use-bundled-ca --no-use-bundled-ca --use-system-ca --no-use-system-ca",
    "--use-env-proxy --no-use-env-proxy --no-extra-info-on-fatal-exception",
    "--enable-fips --no-enable-fips --enable-fips-indicator-events --no-enable-fips-indicator-events",
    "--no-force-fips --no-inspect --no-inspect-brk --no-inspect-wait",
    "--force-async-hooks-checks --no-force-async-hooks-checks",
    "--force-context-aware --no-force-context-aware",
    "--force-node-api-uncaught-exceptions-policy --no-force-node-api-uncaught-exceptions-policy",
    "--global-search-paths --no-global-search-paths --interpreted-frames-native-stack",
    "--test-only --no-test-only --test-forbid-only --no-test-forbid-only",
    "--test-randomize --no-test-randomize --test-coverage-include-all --no-test-coverage-include-all",
    "--test-force-exit --test-update-snapshots --cpu-prof --no-cpu-prof --heap-prof --no-heap-prof",
    "--prof --prof-process --node-memory-debug --worker-snapshot --no-worker-snapshot",
    "--report-compact --no-report-compact --report-exclude-env --no-report-exclude-env",
    "--report-exclude-network --no-report-exclude-network",
    "--report-on-fatalerror --no-report-on-fatalerror --report-on-process-timeout",
    "--report-on-signal --no-report-on-signal --report-uncaught-exception --no-report-uncaught-exception",
    "--openssl-legacy-provider --no-openssl-legacy-provider",
    "--openssl-shared-config --no-openssl-shared-config",
    "--jitless --node-snapshot --no-node-snapshot --expose-gc --no-expose-gc",
    "--async-context-frame --no-async-context-frame --disable-sigusr1 --no-disable-sigusr1",
    "--insecure-http-parser --no-insecure-http-parser",
    "--tls-max-v1.2 --no-tls-max-v1.2 --tls-max-v1.3 --no-tls-max-v1.3",
    "--tls-min-v1.0 --no-tls-min-v1.0 --tls-min-v1.1 --no-tls-min-v1.1",
    "--tls-min-v1.2 --no-tls-min-v1.2 --tls-min-v1.3 --no-tls-min-v1.3",
  ]),
]);

export const NODE_VALUE_FLAGS: ReadonlySet<string> = expandFlagGroups([
  "--test-reporter --test-reporter-destination --test-name-pattern --test-skip-pattern",
  "--test-concurrency --test-shard --test-timeout --test-random-seed --test-rerun-failures",
  "--test-isolation --experimental-test-isolation --test-coverage-branches",
  "--test-coverage-functions --test-coverage-lines --test-coverage-include --test-coverage-exclude",
  "--experimental-test-tag-filter --test-global-setup",
  "--bench-reporter --bench-reporter-destination --bench-name-pattern --bench-skip-pattern",
  "--bench-isolation --bench-samples --bench-warmup",
  "-C --conditions --input-type --watch-path --watch-kill-signal --diagnostic-dir",
  "--redirect-warnings --title --disable-proto --disable-warning --dns-result-order",
  "--cpu-prof-dir --cpu-prof-interval --cpu-prof-name",
  "--heap-prof-dir --heap-prof-interval --heap-prof-name",
  "--heapsnapshot-near-heap-limit --heapsnapshot-signal --icu-data-dir",
  "--inspect-port --debug-port --inspect-publish-uid --localstorage-file",
  "--max-http-header-size --max-old-space-size-percentage",
  "--network-family-autoselection-attempt-timeout --process-timeout",
  "--report-dir --report-directory --report-filename --report-signal",
  "--secure-heap --secure-heap-min --tls-cipher-list --tls-keylog",
  "--trace-event-categories --trace-event-file-pattern --trace-require-module",
  "--unhandled-rejections --use-largepages --v8-pool-size",
  "--allow-fs-read --allow-fs-write --env-file --env-file-if-exists --openssl-config",
]);
