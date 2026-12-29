import { toSafeErrorMessage } from "../../src/review-approval/secret-redaction.ts";
import { collectSecretEnvValues } from "./release-io.ts";
import { runRelease } from "./release-runner.ts";

async function main(): Promise<void> {
  const environment = process.env;
  const secrets = collectSecretEnvValues(environment);
  try {
    const result = await runRelease({
      env: environment,
      workspaceRoot: environment.GITHUB_WORKSPACE?.trim() || process.cwd(),
      onPublished: (artifact) => {
        process.stderr.write(`Published npm artifact: ${JSON.stringify(artifact)}\n`);
      },
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = toSafeErrorMessage(error, "Release workflow failed", secrets)
      .replace(/[\r\n]+/g, " ")
      .trim();
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

await main();
