import type { ReviewProvidersConfig } from "../config.ts";
import {
  evaluateCodexReviewEvidence,
  evaluateCodexSecurityLane,
  type CodexEvidenceInput,
  type CodexReviewState,
} from "./provider-codex.ts";
import { evaluateCubicReviewEvidence, type CubicEvidenceInput } from "./provider-cubic.ts";

export {
  evaluateCodexReviewEvidence,
  evaluateCodexSecurityLane,
  isUneditedComment,
  matchCodexSuggestionsReviewBody,
  parseCodexReceipt,
  parseCodexReviewState,
  type CodexEvidenceInput,
  type CodexReceiptEvidence,
  type CodexReviewEntry,
  type CodexReviewState,
} from "./provider-codex.ts";
export {
  HEX_COMMIT_SHA_PATTERN,
  classifyCubicCheckOutput,
  evaluateCubicReviewEvidence,
  hasReportedFindings,
  isCleanCubicReviewBody,
  stripHtmlComments,
  type CubicCheckOutput,
  type CubicCheckRunEvidence,
  type CubicEvidenceInput,
  type CubicReviewReportEvidence,
} from "./provider-cubic.ts";

export interface AcceptedProvidersEvaluationInput {
  readonly headSha: string;
  readonly latestBaseChangeAt: string | null;
  readonly unresolvedThreadCount: number;
  readonly codex?: Omit<
    CodexEvidenceInput,
    "headSha" | "latestBaseChangeAt" | "unresolvedThreadCount" | "enforceSecurityReviewWhenPresent"
  >;
  readonly cubic?: Omit<CubicEvidenceInput, "headSha" | "latestBaseChangeAt">;
}

export interface AcceptedProvidersOutcome {
  readonly passed: boolean;
  readonly selectedProvider: "codex" | "cubic" | null;
  readonly codexState: CodexReviewState | null;
  readonly reasons: readonly string[];
}

export function evaluateAcceptedProviders(
  config: ReviewProvidersConfig,
  input: AcceptedProvidersEvaluationInput,
): AcceptedProvidersOutcome {
  const codexResult = input.codex
    ? evaluateCodexReviewEvidence({
        ...input.codex,
        headSha: input.headSha,
        latestBaseChangeAt: input.latestBaseChangeAt,
        unresolvedThreadCount: input.unresolvedThreadCount,
        enforceSecurityReviewWhenPresent: config.enforceSecurityReviewWhenPresent,
      })
    : null;
  const securityLaneReasons =
    config.enforceSecurityReviewWhenPresent !== false && input.codex
      ? evaluateCodexSecurityLane(
          {
            ...input.codex,
            headSha: input.headSha,
            latestBaseChangeAt: input.latestBaseChangeAt,
            unresolvedThreadCount: input.unresolvedThreadCount,
          },
          codexResult?.codexState ?? null,
        )
      : [];

  const collectedReasons: string[] = [];
  let selectedProvider: "codex" | "cubic" | null = null;

  for (const provider of config.accepted) {
    if (provider === "codex") {
      if (codexResult && codexResult.reasons.length === 0) {
        selectedProvider = "codex";
        break;
      }
      collectedReasons.push(
        ...(codexResult?.reasons ?? ["Missing Codex review evidence for pull request"]),
      );
    } else if (provider === "cubic") {
      const cubicReasons = input.cubic
        ? evaluateCubicReviewEvidence({
            ...input.cubic,
            headSha: input.headSha,
            latestBaseChangeAt: input.latestBaseChangeAt,
          })
        : ["Missing Cubic review evidence for pull request"];
      if (cubicReasons.length === 0) {
        selectedProvider = "cubic";
        break;
      }
      collectedReasons.push(...cubicReasons);
    }
  }

  if (selectedProvider !== null && securityLaneReasons.length === 0) {
    return {
      passed: true,
      selectedProvider,
      codexState: codexResult?.codexState ?? null,
      reasons: [],
    };
  }
  const combinedReasons =
    selectedProvider !== null ? securityLaneReasons : [...collectedReasons, ...securityLaneReasons];
  return {
    passed: false,
    selectedProvider: null,
    codexState: codexResult?.codexState ?? null,
    reasons: [...new Set(combinedReasons)],
  };
}
