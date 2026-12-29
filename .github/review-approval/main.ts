import {
  parsePullRequestNumber,
  type ApprovalMode,
} from "../../src/review-approval/eligibility.ts";
import { HEX_COMMIT_SHA_PATTERN } from "../../src/review-approval/provider-cubic.ts";
import { toSafeErrorMessage } from "../../src/review-approval/secret-redaction.ts";
import { readStaticRepoKitConfig } from "../../src/review-approval/static-config-loader.ts";
import {
  runReviewApprovalWorkflow,
  validateCorrelationId,
} from "../../src/review-approval/workflow-runner.ts";

function parseMode(rawValue: string | undefined): ApprovalMode {
  if (rawValue === "verify" || rawValue === "approve") return rawValue;
  throw new Error(`Invalid MODE "${rawValue ?? ""}" (expected "verify" or "approve")`);
}

function parseAdmitExecutor(rawValue: string | undefined): boolean {
  if (rawValue === undefined || rawValue === "" || rawValue === "false") return false;
  if (rawValue === "true") return true;
  throw new Error(`Invalid ADMIT_EXECUTOR "${rawValue}" (expected "true", "false", or empty)`);
}

function parseConfirmedHead(rawValue: string | undefined, mode: ApprovalMode): string | undefined {
  const trimmed = rawValue?.trim() ?? "";
  if (!trimmed) {
    if (mode === "approve") throw new Error("Missing required CONFIRMED_HEAD for approve mode");
    return undefined;
  }
  if (!HEX_COMMIT_SHA_PATTERN.test(trimmed)) {
    throw new Error(`Invalid CONFIRMED_HEAD commit SHA "${trimmed}"`);
  }
  return trimmed;
}

function parseRequiredCorrelationId(rawValue: string | undefined): string {
  const trimmed = rawValue?.trim() ?? "";
  if (!trimmed) throw new Error("Missing required CORRELATION_ID");
  return validateCorrelationId(trimmed);
}

async function main(): Promise<void> {
  const environment = process.env;
  const readToken = environment.READ_TOKEN?.trim() || undefined;
  let clientId: string | undefined;
  let privateKey: string | undefined;
  try {
    const workspaceRoot = environment.GITHUB_WORKSPACE?.trim() || process.cwd();
    const config = readStaticRepoKitConfig(workspaceRoot, "repo-kit.config.ts");
    const appConfig = config.identity.app;
    if (appConfig?.clientIdEnv) clientId = environment[appConfig.clientIdEnv];
    if (appConfig?.privateKeyEnv) privateKey = environment[appConfig.privateKeyEnv];
    const mode = parseMode(environment.MODE);
    const pullRequestRaw = environment.PULL_REQUEST?.trim() ?? "";
    const pullRequestNumber = parsePullRequestNumber(pullRequestRaw);
    const confirmedHead = parseConfirmedHead(environment.CONFIRMED_HEAD, mode);
    const correlationId = parseRequiredCorrelationId(environment.CORRELATION_ID);
    const admitExecutor = parseAdmitExecutor(environment.ADMIT_EXECUTOR);
    if (!readToken) throw new Error("Missing required READ_TOKEN");
    const result = await runReviewApprovalWorkflow({
      config,
      mode,
      pullRequestNumber,
      ...(confirmedHead !== undefined ? { confirmedHead } : {}),
      correlationId,
      admitExecutor,
      repositoryRoot: workspaceRoot,
      readToken,
      ...(mode === "approve" ? { clientId, privateKey } : {}),
      environment,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const secrets = [readToken, clientId, privateKey];
    const message = toSafeErrorMessage(error, "Review approval workflow failed", secrets)
      .replace(/[\r\n]+/g, " ")
      .trim();
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

await main();
