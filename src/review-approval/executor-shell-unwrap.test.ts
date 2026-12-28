import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";
import {
  baseNameOf,
  readFlagValue,
  splitFlag,
  unwrapCommandSegment,
  type UnwrappedCommandSegment,
} from "./executor-shell-unwrap.ts";

function bare(value: string): ShellToken {
  return { value, quoted: "none", hadDynamicExpansion: false };
}

function unwrapSource(source: string): UnwrappedCommandSegment[] {
  return tokenizeShellEvents(source)
    .filter((event) => event.kind === "segment")
    .map((event) => unwrapCommandSegment(event.tokens));
}

const tokenValues = (segment: UnwrappedCommandSegment | undefined): string[] =>
  segment ? segment.tokens.map((token) => token.value) : [];

describe("executor-shell-unwrap helpers and keywords", () => {
  it("extracts base names, splits flags, and reads attached or separated flag values", () => {
    assert.equal(baseNameOf("/usr/bin/env"), "env");
    assert.equal(baseNameOf("./scripts/pnpm.sh"), "pnpm.sh");
    assert.equal(baseNameOf("dir/"), "dir");
    assert.deepEqual(splitFlag("--unset=FOO"), { name: "--unset", inlineValue: "FOO" });
    assert.deepEqual(splitFlag("-i"), { name: "-i", inlineValue: null });

    const separated = readFlagValue([bare("-u"), bare("FOO"), bare("node")], 0, "-u");
    assert.ok(!("error" in separated));
    assert.equal(separated.token.value, "FOO");
    assert.equal(separated.nextIndex, 2);

    const attached = readFlagValue([bare("-uBAR")], 0, "-u");
    assert.ok(!("error" in attached));
    assert.equal(attached.token.value, "BAR");
    assert.equal(attached.nextIndex, 1);

    const equals = readFlagValue([bare("--unset=BAZ")], 0, "--unset");
    assert.ok(!("error" in equals));
    assert.equal(equals.token.value, "BAZ");
    assert.equal(equals.nextIndex, 1);

    assert.ok("error" in readFlagValue([bare("-u")], 0, "-u"));
  });

  it("strips control-flow prefix keywords and handles inert closing keywords", () => {
    const prefixed = unwrapCommandSegment([bare("if"), bare("!"), bare("node"), bare("check.mjs")]);
    assert.equal(prefixed.unsupportedReason, null);
    assert.deepEqual(tokenValues(prefixed), ["node", "check.mjs"]);

    for (const keyword of ["fi", "done", "}", "esac", "[["]) {
      const inert = unwrapCommandSegment([bare(keyword)]);
      assert.equal(inert.unsupportedReason, null);
      assert.deepEqual(inert.tokens, []);

      const trailing = unwrapCommandSegment([bare(keyword), bare("extra")]);
      assert.match(trailing.unsupportedReason ?? "", /Unexpected trailing tokens/);
    }
  });

  it("allows benign function declarations and rejects shadowed executor names", () => {
    const benign = unwrapSource("cleanup() { echo bye; }");
    assert.equal(benign[0]?.unsupportedReason, null);
    assert.deepEqual(benign[0]?.tokens, []);

    for (const shadowed of ["node", "pnpm", "cd", "bash", "scripts/pnpm.sh", "export", "builtin"]) {
      const result = unwrapCommandSegment([bare("function"), bare(shadowed)]);
      assert.match(result.unsupportedReason ?? "", /shadows executor command/);
    }

    const trailing = unwrapCommandSegment([bare("function"), bare("helper"), bare("extra")]);
    assert.match(trailing.unsupportedReason ?? "", /Unexpected trailing tokens/);
  });
});

describe("executor-shell-unwrap assignments and declaration builtins", () => {
  it("parses bare assignments and appends while ignoring quoted KEY=VAL strings", () => {
    const [assigned] = unwrapSource("FOO=1 BAR+=2 node run.mjs");
    assert.equal(assigned?.unsupportedReason, null);
    assert.deepEqual(assigned?.assignments, [
      { name: "FOO", value: "1", hadDynamicExpansion: false, isAppend: false },
      { name: "BAR", value: "2", hadDynamicExpansion: true, isAppend: true },
    ]);
    assert.deepEqual(tokenValues(assigned), ["node", "run.mjs"]);

    const [arrayAppend] = unwrapSource('arr+=("$dynamic")');
    assert.equal(arrayAppend?.unsupportedReason, null);
    assert.deepEqual(arrayAppend?.assignments, [
      { name: "arr", value: "(...)", hadDynamicExpansion: true, isAppend: true },
    ]);
    assert.deepEqual(arrayAppend?.tokens, []);

    const [quoted] = unwrapSource('"FOO=1" argument');
    assert.equal(quoted?.unsupportedReason, null);
    assert.deepEqual(quoted?.assignments, []);
    assert.deepEqual(tokenValues(quoted), ["FOO=1", "argument"]);

    const [wrappedShell] = unwrapSource('./src/env ./src/bash -c "echo ok"');
    assert.deepEqual(
      wrappedShell?.consumedExecutableTokens.map((token) => token.value),
      ["./src/env", "./src/bash"],
    );
    const [slashedBuiltin] = unwrapSource("./src/export FOO=1");
    assert.deepEqual(tokenValues(slashedBuiltin), ["./src/export", "FOO=1"]);
  });

  it("handles export/declare/local flags and rejects slashed builtin masquerading", () => {
    const [exported] = unwrapSource("export PATH=/opt/bin:$PATH");
    assert.equal(exported?.unsupportedReason, null);
    assert.equal(exported?.tokens.length, 0);
    assert.equal(exported?.assignments[0]?.name, "PATH");
    assert.equal(exported?.assignments[0]?.hadDynamicExpansion, true);
    assert.equal(exported?.assignments[0]?.pathSafeValue, "/opt/bin:$PATH");
    assert.equal(exported?.assignments[0]?.hasNonPathDynamicExpansion, undefined);

    const [unsafeExport] = unwrapSource('export PATH="$PWD:/opt/bin"');
    assert.equal(unsafeExport?.assignments[0]?.hasNonPathDynamicExpansion, true);

    const [quotedExport] = unwrapSource('export "MODE=test" "PATH+=/opt/bin"');
    assert.equal(quotedExport?.unsupportedReason, null);
    assert.deepEqual(quotedExport?.assignments, [
      { name: "MODE", value: "test", hadDynamicExpansion: false, isAppend: false },
      { name: "PATH", value: "/opt/bin", hadDynamicExpansion: true, isAppend: true },
    ]);

    const [declared] = unwrapSource("declare +x -a items");
    assert.equal(declared?.unsupportedReason, null);
    assert.deepEqual(declared?.tokens, []);

    const [unexportName] = unwrapSource("export -n MODE");
    assert.equal(unexportName?.unsupportedReason, null);
    assert.deepEqual(unexportName?.assignments, []);
    assert.deepEqual(unexportName?.tokens, []);

    const [unexportAssign] = unwrapSource("export -n MODE=node");
    assert.equal(unexportAssign?.unsupportedReason, null);
    assert.deepEqual(unexportAssign?.assignments, [
      { name: "MODE", value: "node", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(unexportAssign?.tokens, []);

    assert.match(unwrapSource("export +x")[0]?.unsupportedReason ?? "", /Unsupported "export"/);

    const [readonlyValue] = unwrapSource("readonly VALUE=node");
    assert.equal(readonlyValue?.unsupportedReason, null);
    assert.deepEqual(readonlyValue?.assignments, [
      { name: "VALUE", value: "node", hadDynamicExpansion: false, isAppend: false },
    ]);

    const [readonlyArray] = unwrapSource("readonly -a ITEMS=(one two)");
    assert.equal(readonlyArray?.unsupportedReason, null);
    assert.deepEqual(readonlyArray?.assignments, [
      { name: "ITEMS", value: "(...)", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.match(unwrapSource("readonly -n")[0]?.unsupportedReason ?? "", /Unsupported "readonly"/);
    assert.match(unwrapSource("readonly +a")[0]?.unsupportedReason ?? "", /Unsupported "readonly"/);

    for (const nameref of [
      "declare -n ALIAS=TARGET",
      "local -n ALIAS=TARGET",
      "declare +n ALIAS",
    ]) {
      assert.match(unwrapSource(nameref)[0]?.unsupportedReason ?? "", /nameref attribute/);
    }
    for (const transforming of [
      "declare -u UPPER=value",
      "typeset -u UPPER=val",
      "declare -l LOWER=VALUE",
      "declare -i COUNT=1+2",
      "declare +i COUNT=1",
    ]) {
      assert.match(
        unwrapSource(transforming)[0]?.unsupportedReason ?? "",
        /Value-transforming declaration attribute/,
      );
    }
    assert.match(
      unwrapSource("local -I COUNT=1")[0]?.unsupportedReason ?? "",
      /Unsupported "local"/,
    );

    const [slashedExport] = unwrapSource("./mutable/export FOO=1");
    assert.equal(slashedExport?.unsupportedReason, null);
    assert.equal(slashedExport?.tokens[0]?.value, "./mutable/export");

    const [slashedCommand] = unwrapSource("./mutable/command -v node");
    assert.equal(slashedCommand?.unsupportedReason, null);
    assert.equal(slashedCommand?.inertLookup, false);
    assert.equal(slashedCommand?.tokens[0]?.value, "./mutable/command");

    const [slashedSource] = unwrapSource("./mutable/source script.sh");
    assert.equal(slashedSource?.unsupportedReason, null);
    assert.equal(slashedSource?.tokens[0]?.value, "./mutable/source");
  });
});

describe("executor-shell-unwrap wrapper commands", () => {
  it("unwraps env flags and assignments and fails closed on chdir or split-string", () => {
    const [clean] = unwrapSource("/usr/bin/env -i -u OLD --unset=DROP KEY=VAL node script.mjs");
    assert.equal(clean?.unsupportedReason, null);
    assert.deepEqual(clean?.assignments, [
      { name: "KEY", value: "VAL", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(clean), ["node", "script.mjs"]);

    const [afterDash] = unwrapSource("env -- MODE=test --foo=bar node check.mjs");
    assert.equal(afterDash?.unsupportedReason, null);
    assert.equal(afterDash?.externalExecution, true);
    assert.deepEqual(afterDash?.assignments, [
      { name: "MODE", value: "test", hadDynamicExpansion: false, isAppend: false },
      { name: "--foo", value: "bar", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(afterDash), ["node", "check.mjs"]);

    const [singleDash] = unwrapSource("env - MODE=test build.mode=prod node");
    assert.equal(singleDash?.unsupportedReason, null);
    assert.deepEqual(singleDash?.assignments, [
      { name: "MODE", value: "test", hadDynamicExpansion: false, isAppend: false },
      { name: "build.mode", value: "prod", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(singleDash), ["node"]);

    assert.match(
      unwrapSource("env - -C /tmp node")[0]?.unsupportedReason ?? "",
      /Unsupported env flag/,
    );
    assert.deepEqual(tokenValues(unwrapSource("env -iu FOO node")[0]), ["node"]);
    assert.deepEqual(tokenValues(unwrapSource("env -ui FOO node")[0]), ["FOO", "node"]);

    const [flagAfterAssignment] = unwrapSource("env MODE=test -u MODE node check.mjs");
    assert.equal(flagAfterAssignment?.unsupportedReason, null);
    assert.deepEqual(flagAfterAssignment?.assignments, [
      { name: "MODE", value: "test", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(flagAfterAssignment), ["-u", "MODE", "node", "check.mjs"]);

    const [multiAssignments] = unwrapSource("env -i FIRST=1 SECOND=2 node check.mjs");
    assert.equal(multiAssignments?.unsupportedReason, null);
    assert.deepEqual(multiAssignments?.assignments, [
      { name: "FIRST", value: "1", hadDynamicExpansion: false, isAppend: false },
      { name: "SECOND", value: "2", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(multiAssignments), ["node", "check.mjs"]);

    const [unsetLetterC] = unwrapSource("env -uC node script.mjs");
    assert.equal(unsetLetterC?.unsupportedReason, null);
    assert.deepEqual(tokenValues(unsetLetterC), ["node", "script.mjs"]);

    const [appendInEnv] = unwrapSource("env FOO+=bar node");
    assert.deepEqual(appendInEnv?.assignments, [
      { name: "FOO+", value: "bar", hadDynamicExpansion: false, isAppend: false },
    ]);
    assert.deepEqual(tokenValues(appendInEnv), ["node"]);

    for (const unsafe of [
      "env -C /tmp node",
      "env -iC /tmp node",
      "env --chdir=/tmp node",
      "env -S 'node -v'",
      "env --split-string='node -v'",
      "env --unknown node",
    ]) {
      const [result] = unwrapSource(unsafe);
      assert.match(result?.unsupportedReason ?? "", /Unsupported env flag/);
    }
  });

  it("handles command, time, exec, and eval wrappers strictly", () => {
    const [lookupV] = unwrapSource("command -v node");
    assert.equal(lookupV?.unsupportedReason, null);
    assert.equal(lookupV?.inertLookup, true);
    assert.deepEqual(lookupV?.tokens, []);

    const [lookupPv] = unwrapSource("command -pv node");
    assert.equal(lookupPv?.unsupportedReason, null);
    assert.equal(lookupPv?.inertLookup, true);
    assert.deepEqual(lookupPv?.tokens, []);

    const [passthroughP] = unwrapSource("command -p -- node check.mjs");
    assert.equal(passthroughP?.unsupportedReason, null);
    assert.equal(passthroughP?.inertLookup, false);
    assert.deepEqual(tokenValues(passthroughP), ["node", "check.mjs"]);

    const [commandUnknown] = unwrapSource("command -x node");
    assert.match(commandUnknown?.unsupportedReason ?? "", /Unsupported command flag/);

    const [timeOk] = unwrapSource("time -p node check.mjs");
    assert.equal(timeOk?.unsupportedReason, null);
    assert.deepEqual(tokenValues(timeOk), ["node", "check.mjs"]);

    const [timeUnsafe] = unwrapSource("/usr/bin/time -o out node");
    assert.match(timeUnsafe?.unsupportedReason ?? "", /Unsupported time flag/);

    const [execOk] = unwrapSource("exec -l -c -a worker node check.mjs");
    assert.equal(execOk?.unsupportedReason, null);
    assert.deepEqual(tokenValues(execOk), ["node", "check.mjs"]);

    const [execCombined] = unwrapSource("exec -la worker node check.mjs");
    assert.equal(execCombined?.unsupportedReason, null);
    assert.deepEqual(tokenValues(execCombined), ["node", "check.mjs"]);
    assert.match(unwrapSource("exec -la")[0]?.unsupportedReason ?? "", /Missing value/);

    const [execUnknown] = unwrapSource("exec -z node");
    assert.match(execUnknown?.unsupportedReason ?? "", /Unsupported exec flag/);

    const [evalRejected] = unwrapSource('eval "echo hi"');
    assert.match(evalRejected?.unsupportedReason ?? "", /eval/);

    assert.deepEqual(tokenValues(unwrapSource("builtin cd /tmp")[0]), ["cd", "/tmp"]);
    assert.match(unwrapSource('builtin eval "echo hi"')[0]?.unsupportedReason ?? "", /eval/);

    const [envCommand] = unwrapSource("env command -v node");
    assert.equal(envCommand?.inertLookup, false);
    assert.equal(envCommand?.externalExecution, true);
    assert.deepEqual(tokenValues(envCommand), ["command", "-v", "node"]);

    const [execCommand] = unwrapSource("exec command -v node");
    assert.equal(execCommand?.inertLookup, false);
    assert.equal(execCommand?.externalExecution, true);
    assert.deepEqual(tokenValues(execCommand), ["command", "-v", "node"]);
  });
});

describe("executor-shell-unwrap shell executables", () => {
  it("extracts inline commands and handles combined -o/-O flags accurately", () => {
    const [inline] = unwrapSource('bash -euo pipefail -c "node check.mjs"');
    assert.equal(inline?.unsupportedReason, null);
    assert.deepEqual(inline?.tokens, []);
    assert.deepEqual(inline?.shellInvocation, {
      kind: "inline",
      command: "node check.mjs",
      hadDynamicExpansion: false,
    });

    const [combinedOptions] = unwrapSource('bash -oO errexit extglob -c "echo $USER"');
    assert.equal(combinedOptions?.unsupportedReason, null);
    assert.deepEqual(combinedOptions?.shellInvocation, {
      kind: "inline",
      command: "echo ",
      hadDynamicExpansion: true,
    });

    const [missingOptionValue] = unwrapSource("bash -oO errexit");
    assert.match(missingOptionValue?.unsupportedReason ?? "", /Missing value for shell flag/);

    const [hiddenCommandFlag] = unwrapSource('bash -o -c "script.sh"');
    assert.equal(hiddenCommandFlag?.unsupportedReason, null);
    assert.equal(hiddenCommandFlag?.shellInvocation?.kind, "file");
  });

  it("extracts script files, preserves pnpm.sh tokens, and rejects rcfile or stdin", () => {
    const [pnpmCall] = unwrapSource("bash --norc --noprofile -- scripts/pnpm.sh run check:docs");
    assert.equal(pnpmCall?.unsupportedReason, null);
    assert.deepEqual(pnpmCall?.shellInvocation, {
      kind: "file",
      path: "scripts/pnpm.sh",
      arguments: ["run", "check:docs"],
      hadDynamicExpansion: false,
    });
    assert.deepEqual(tokenValues(pnpmCall), ["scripts/pnpm.sh", "run", "check:docs"]);

    const [otherScript] = unwrapSource("/bin/sh --posix scripts/helper.sh arg1");
    assert.equal(otherScript?.unsupportedReason, null);
    assert.deepEqual(otherScript?.tokens, []);
    assert.deepEqual(otherScript?.shellInvocation, {
      kind: "file",
      path: "scripts/helper.sh",
      arguments: ["arg1"],
      hadDynamicExpansion: false,
    });

    for (const unsafe of [
      'bash --rcfile /tmp/evil -c "echo hi"',
      "bash --init-file /tmp/evil script.sh",
      "bash -s",
      "bash -es",
      "bash",
    ]) {
      const [result] = unwrapSource(unsafe);
      assert.match(result?.unsupportedReason ?? "", /Unsupported shell flag|reads from stdin/);
    }
  });
});
