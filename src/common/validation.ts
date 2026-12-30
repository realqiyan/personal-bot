export const acpBackendPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isAcpBackend(value: unknown): value is string {
  return typeof value === "string" && acpBackendPattern.test(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Shared grammar for host identifiers in message archives and queries. */
export const messageIdentifierPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export function isMessageIdentifier(value: unknown): value is string {
  return typeof value === "string" && messageIdentifierPattern.test(value);
}

export function isOneOf<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return typeof value === "string" && (choices as readonly string[]).includes(value);
}

/** Endpoint bases are displayed in setup, status and cache metadata. */
export function validEmbeddingUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim()) ||
    /[?#\x00-\x1f\x7f]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}
