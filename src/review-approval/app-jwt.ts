import { createSign, type KeyLike } from "node:crypto";

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/**
 * Creates a short-lived RS256 GitHub App JWT that stays solely in memory.
 * Callers own credential loading, validation, and secret-safe error reporting.
 */
export function createAppJwt(
  clientId: string,
  privateKey: KeyLike,
  nowMilliseconds: number,
): string {
  if (typeof clientId !== "string" || clientId.trim().length === 0) {
    throw new Error("GitHub App client ID must be a non-empty string");
  }
  if (!Number.isFinite(nowMilliseconds)) {
    throw new Error("GitHub App JWT timestamp must be a finite number");
  }
  const currentSeconds = Math.floor(nowMilliseconds / 1000);
  const header = encodeBase64UrlJson({ alg: "RS256", typ: "JWT" });
  const payload = encodeBase64UrlJson({
    iat: currentSeconds - 60,
    exp: currentSeconds + 540,
    iss: clientId,
  });
  const message = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(message);
  return `${message}.${signer.sign(privateKey, "base64url")}`;
}

export const appJwt = createAppJwt;
