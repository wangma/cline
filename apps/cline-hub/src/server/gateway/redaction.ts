import type { GatewayAuditRecord } from "./types";

/**
 * Patterns that catch the most common credential shapes in command lines and
 * judge/audit text. Redaction is best-effort and applied before anything is
 * written to the gateway audit log.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[
		/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
		"[REDACTED_PRIVATE_KEY]",
	],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
	[/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]"],
	[/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_GOOGLE_KEY]"],
	[
		/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
		"[REDACTED_JWT]",
	],
	[/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
	[
		/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
		"$1[REDACTED]",
	],
	[
		/(--(?:password|token|secret|api-key|apikey|auth)\s+)(\S+)/gi,
		"$1[REDACTED]",
	],
	[/\/\/([^/\s:@]+):([^/\s@]+)@/g, "//[REDACTED]:[REDACTED]@"],
];

export function redactSecrets(text: string): string {
	let output = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		output = output.replace(pattern, replacement);
	}
	return output;
}

export function redactAuditRecord(record: GatewayAuditRecord): GatewayAuditRecord {
	return {
		...record,
		commands: record.commands.map(redactSecrets),
		reasons: record.reasons.map(redactSecrets),
		rollback: redactSecrets(record.rollback),
		...(record.segments
			? {
					segments: record.segments.map((segment) => ({
						...segment,
						raw: redactSecrets(segment.raw),
					})),
				}
			: {}),
		...(record.judge
			? {
					judge: {
						...record.judge,
						...(record.judge.reason
							? { reason: redactSecrets(record.judge.reason) }
							: {}),
						...(record.judge.rollback
							? { rollback: redactSecrets(record.judge.rollback) }
							: {}),
						...(record.judge.error
							? { error: redactSecrets(record.judge.error) }
							: {}),
					},
				}
			: {}),
	};
}
