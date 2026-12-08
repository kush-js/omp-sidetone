/**
 * Narrow an untrusted event, session entry, or JSON payload at the extension
 * boundary. Field access still goes through explicit `typeof` checks.
 */
export function asObject(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}
