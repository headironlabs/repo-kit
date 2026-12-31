import type { BranchAdmissionRule, RepoKitConfig } from "../config.ts";
import {
  GitHubHttpError,
  asObject,
  githubJson,
  type GitHubRequestOptions,
} from "./github-client.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";

export interface PromotionBranchRule {
  readonly base: string;
  readonly prefix: string;
  readonly sourceBranch: string;
}

export interface PromotionProvenanceStatus {
  readonly verified: boolean;
  readonly reasons: readonly string[];
}

export interface BranchTargetEvaluation {
  readonly reasons: string[];
  readonly requireProviderReview: boolean;
  readonly promotionRules: readonly PromotionBranchRule[];
}

const PROMOTION_SUFFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidPromotionBranchName(headRefName: string, prefix: string): boolean {
  if (!prefix || !headRefName.startsWith(prefix)) return false;
  const suffix = headRefName.slice(prefix.length);
  return (
    PROMOTION_SUFFIX_PATTERN.test(suffix) &&
    !suffix.includes("..") &&
    !suffix.endsWith(".") &&
    !suffix.endsWith(".lock")
  );
}

export function evaluateBranchTargetPolicy(
  baseRef: string,
  headRefName: string,
  rules: readonly BranchAdmissionRule[],
): BranchTargetEvaluation {
  const baseRules = rules.filter((rule) => rule.base === baseRef);
  if (baseRules.length === 0) {
    const allowed = [...new Set(rules.map((rule) => rule.base))].join(", ");
    return {
      reasons: [`Base branch "${baseRef}" is not allowed (expected one of: ${allowed})`],
      requireProviderReview: true,
      promotionRules: [],
    };
  }
  const protectedBases = new Set(rules.map((rule) => rule.base));
  const reservedPromotionPrefixes = [
    ...new Set(
      rules
        .filter((rule) => rule.allowedHeads.kind === "promotion")
        .map((rule) => (rule.allowedHeads.kind === "promotion" ? rule.allowedHeads.prefix : ""))
        .filter(Boolean),
    ),
  ];
  const reasons: string[] = [];
  const matched: BranchAdmissionRule[] = [];
  const promotionRules: PromotionBranchRule[] = [];
  for (const rule of baseRules) {
    if (rule.allowedHeads.kind === "exact") {
      if (headRefName === rule.allowedHeads.branch) matched.push(rule);
      else
        reasons.push(
          `Pull requests targeting ${baseRef} must originate from branch "${rule.allowedHeads.branch}" (found "${headRefName || "empty"}")`,
        );
    } else if (rule.allowedHeads.kind === "promotion") {
      if (
        !headRefName ||
        protectedBases.has(headRefName) ||
        !isValidPromotionBranchName(headRefName, rule.allowedHeads.prefix)
      ) {
        reasons.push(
          `Pull requests targeting ${baseRef} must originate from a promotion branch matching "${rule.allowedHeads.prefix}<label>" (found "${headRefName || "empty"}")`,
        );
      } else {
        matched.push(rule);
        promotionRules.push({
          base: rule.base,
          prefix: rule.allowedHeads.prefix,
          sourceBranch: rule.allowedHeads.sourceBranch,
        });
      }
    } else if (!headRefName || protectedBases.has(headRefName)) {
      reasons.push(
        `Pull requests targeting ${baseRef} must originate from a non-protected branch (found "${headRefName || "empty"}")`,
      );
    } else {
      const reservedPrefix = reservedPromotionPrefixes.find((prefix) =>
        headRefName.startsWith(prefix),
      );
      if (reservedPrefix !== undefined) {
        reasons.push(
          `Head branch "${headRefName}" uses reserved promotion prefix "${reservedPrefix}" for base "${baseRef}"`,
        );
        continue;
      }
      const forbiddenPrefix = rule.allowedHeads.forbiddenPrefixes?.find((prefix) =>
        headRefName.startsWith(prefix),
      );
      if (forbiddenPrefix !== undefined) {
        reasons.push(
          `Head branch "${headRefName}" uses forbidden prefix "${forbiddenPrefix}" for base "${baseRef}"`,
        );
      } else {
        matched.push(rule);
      }
    }
  }
  if (matched.length === 0) {
    return { reasons, requireProviderReview: true, promotionRules: [] };
  }
  return {
    reasons: [],
    requireProviderReview: !matched.every((rule) => rule.requireProviderReview === false),
    promotionRules,
  };
}

export function evaluateBranchTarget(
  baseRef: string,
  headRefName: string,
  rules: readonly BranchAdmissionRule[],
): string[] {
  return evaluateBranchTargetPolicy(baseRef, headRefName, rules).reasons;
}

function encodeBranchRefPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

function readCommitSha(value: unknown): string | null {
  return typeof value === "string" && HEX_COMMIT_SHA_PATTERN.test(value) ? value : null;
}

async function fetchBranchTipSha(
  repository: string,
  branch: string,
  requestOptions: GitHubRequestOptions,
): Promise<{ readonly sha?: string; readonly error?: string }> {
  let raw: unknown;
  try {
    raw = await githubJson(
      `/repos/${repository}/git/ref/heads/${encodeBranchRefPath(branch)}`,
      requestOptions,
    );
  } catch (error) {
    if (error instanceof GitHubHttpError && (error.status === 404 || error.status === 422)) {
      return {
        error: `Promotion branch ref "refs/heads/${branch}" could not be resolved (HTTP ${error.status})`,
      };
    }
    throw error;
  }
  const payload = asObject(raw);
  const objectRecord = asObject(payload?.object);
  const tipSha = readCommitSha(objectRecord?.sha);
  if (
    !payload ||
    payload.ref !== `refs/heads/${branch}` ||
    objectRecord?.type !== "commit" ||
    tipSha === null
  ) {
    return {
      error: `Promotion branch ref "refs/heads/${branch}" did not resolve to an exact commit object`,
    };
  }
  return { sha: tipSha };
}

async function verifySinglePromotionPair(
  repository: string,
  headSha: string,
  baseBranch: string,
  sourceBranch: string,
  requestOptions: GitHubRequestOptions,
): Promise<string[]> {
  if (!HEX_COMMIT_SHA_PATTERN.test(headSha)) {
    return [`Invalid promotion pull request head SHA: ${headSha}`];
  }
  const [baseTip, sourceTip, rawHeadCommit] = await Promise.all([
    fetchBranchTipSha(repository, baseBranch, requestOptions),
    fetchBranchTipSha(repository, sourceBranch, requestOptions),
    githubJson(`/repos/${repository}/commits/${encodeURIComponent(headSha)}`, requestOptions).catch(
      (error) => {
        if (error instanceof GitHubHttpError && (error.status === 404 || error.status === 422)) {
          return null;
        }
        throw error;
      },
    ),
  ]);
  const reasons: string[] = [];
  if (baseTip.error) reasons.push(baseTip.error);
  if (sourceTip.error) reasons.push(sourceTip.error);
  const headCommit = asObject(rawHeadCommit);
  if (!headCommit || headCommit.sha !== headSha) {
    reasons.push(`Promotion commit ${headSha} could not be resolved`);
    return reasons;
  }
  const liveBaseSha = baseTip.sha;
  const liveSourceSha = sourceTip.sha;
  if (!liveBaseSha || !liveSourceSha) return reasons;
  const parents = Array.isArray(headCommit.parents) ? headCommit.parents : [];
  const parentBaseSha = readCommitSha(asObject(parents[0])?.sha);
  const parentSourceSha = readCommitSha(asObject(parents[1])?.sha);
  if (parents.length !== 2 || parentBaseSha !== liveBaseSha || parentSourceSha !== liveSourceSha) {
    reasons.push(
      `Promotion commit ${headSha} must be a two-parent merge of current "${baseBranch}" (${liveBaseSha}) and "${sourceBranch}" (${liveSourceSha})`,
    );
  }
  const headCommitDetail = asObject(headCommit.commit);
  const verification = asObject(headCommitDetail?.verification);
  if (verification?.verified !== true) {
    reasons.push(`Promotion commit ${headSha} must carry a verified signature`);
  }
  const headTreeSha = readCommitSha(asObject(headCommitDetail?.tree)?.sha);
  if (headTreeSha === null) {
    reasons.push(`Promotion commit ${headSha} is missing a valid Git tree SHA`);
    return reasons;
  }
  let rawSourceCommit: unknown;
  try {
    rawSourceCommit = await githubJson(
      `/repos/${repository}/commits/${encodeURIComponent(liveSourceSha)}`,
      requestOptions,
    );
  } catch (error) {
    if (error instanceof GitHubHttpError && (error.status === 404 || error.status === 422)) {
      reasons.push(`Promotion source commit ${liveSourceSha} could not be resolved`);
      return reasons;
    }
    throw error;
  }
  const sourceCommit = asObject(rawSourceCommit);
  const sourceTreeSha = readCommitSha(asObject(asObject(sourceCommit?.commit)?.tree)?.sha);
  if (!sourceCommit || sourceCommit.sha !== liveSourceSha || sourceTreeSha === null) {
    reasons.push(`Promotion source commit ${liveSourceSha} is missing a valid Git tree SHA`);
    return reasons;
  }
  if (headTreeSha !== sourceTreeSha) {
    reasons.push(
      `Promotion commit ${headSha} tree (${headTreeSha}) must match "${sourceBranch}" (${liveSourceSha}) tree (${sourceTreeSha})`,
    );
  }
  return reasons;
}

export async function evaluateLivePromotionProvenance(
  config: Readonly<RepoKitConfig>,
  pullRequest: { readonly baseRef: string; readonly headRefName: string; readonly headSha: string },
  requestOptions: GitHubRequestOptions,
): Promise<PromotionProvenanceStatus | undefined> {
  const rules = config.reviewApproval?.targetBranches ?? [];
  const branchPolicy = evaluateBranchTargetPolicy(
    pullRequest.baseRef,
    pullRequest.headRefName,
    rules,
  );
  if (branchPolicy.promotionRules.length === 0) return undefined;
  const seenPairs = new Set<string>();
  const reasons: string[] = [];
  for (const rule of branchPolicy.promotionRules) {
    const key = `${rule.base}\0${rule.sourceBranch}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    const pairReasons = await verifySinglePromotionPair(
      config.identity.repository,
      pullRequest.headSha,
      rule.base,
      rule.sourceBranch,
      requestOptions,
    );
    if (pairReasons.length === 0) {
      return { verified: true, reasons: [] };
    }
    reasons.push(...pairReasons);
  }
  return { verified: false, reasons };
}
