const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const AUTHORIZATION_SCHEME_PATTERN = /\b(Bearer|token|Basic)\s+\S+/gi;
const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g;

function expandSecretVariants(secrets: readonly (string | undefined)[]): string[] {
  const variants = new Set<string>();
  const addVariant = (candidate: string): void => {
    if (candidate.length > 0) variants.add(candidate);
  };
  for (const rawSecret of secrets) {
    if (!rawSecret) continue;
    const trimmed = rawSecret.trim();
    const unixNewlines = rawSecret.replaceAll("\r\n", "\n");
    const windowsNewlines = unixNewlines.replaceAll("\n", "\r\n");
    const escapedNewlines = unixNewlines.replaceAll("\n", "\\n");
    for (const form of [rawSecret, trimmed, unixNewlines, windowsNewlines, escapedNewlines]) {
      addVariant(form);
      addVariant(encodeURIComponent(form));
    }
  }
  return [...variants].sort((left, right) => right.length - left.length);
}

export function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let redacted = message.replace(PEM_PRIVATE_KEY_PATTERN, "[redacted]");
  for (const variant of expandSecretVariants(secrets)) {
    redacted = redacted.replaceAll(variant, "[redacted]");
  }
  redacted = redacted.replace(AUTHORIZATION_SCHEME_PATTERN, "$1 [redacted]");
  redacted = redacted.replace(GITHUB_TOKEN_PATTERN, "[redacted]");
  return redacted;
}

export function toSafeErrorMessage(
  error: unknown,
  fallback: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  const rawMessage = error instanceof Error ? error.message : fallback;
  return redactSecrets(rawMessage, secrets);
}
