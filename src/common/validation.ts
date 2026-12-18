export const acpBackendPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isAcpBackend(value: unknown): value is string {
  return typeof value === "string" && acpBackendPattern.test(value);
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
