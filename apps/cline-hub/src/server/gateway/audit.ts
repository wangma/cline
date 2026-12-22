import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactAuditRecord, redactSecrets } from "./redaction";
import type {
	GatewayAuditEntry,
	GatewayAuditRecord,
	GatewayModeAuditRecord,
} from "./types";

export function resolveAuditPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.CLINE_HUB_GATEWAY_AUDIT?.trim();
	if (override) return override;
	const hubHome =
		env.CLINE_HUB_HOME?.trim() || path.join(os.homedir(), ".cline-hub");
	return path.join(hubHome, "gateway-audit.jsonl");
}

/**
 * Appends one redacted audit record as a JSON line. Audit writes are
 * best-effort: a failure to write must never block an approval decision, so
 * callers receive the error instead of an exception.
 */
function isModeAuditRecord(
	record: GatewayAuditEntry,
): record is GatewayModeAuditRecord {
	return (record as GatewayModeAuditRecord).type === "gateway_mode_changed";
}

function redactAuditEntry(record: GatewayAuditEntry): GatewayAuditEntry {
	if (isModeAuditRecord(record)) {
		return {
			...record,
			experimentGroup: redactSecrets(record.experimentGroup),
			updatedBy: redactSecrets(record.updatedBy),
			...(record.persistError
				? { persistError: redactSecrets(record.persistError) }
				: {}),
		};
	}
	const redacted = redactAuditRecord(record);
	return {
		...redacted,
		...(redacted.legacyReason
			? { legacyReason: redactSecrets(redacted.legacyReason) }
			: {}),
		...(redacted.experimentGroup
			? { experimentGroup: redactSecrets(redacted.experimentGroup) }
			: {}),
	};
}

export function appendAuditRecord(
	record: GatewayAuditEntry,
	options: { path?: string; env?: NodeJS.ProcessEnv } = {},
): { ok: true; path: string } | { ok: false; path: string; error: string } {
	const auditPath = options.path ?? resolveAuditPath(options.env);
	try {
		fs.mkdirSync(path.dirname(auditPath), { recursive: true });
		fs.appendFileSync(
			auditPath,
			`${JSON.stringify(redactAuditEntry(record))}\n`,
			"utf8",
		);
		return { ok: true, path: auditPath };
	} catch (error) {
		return {
			ok: false,
			path: auditPath,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function readAuditEntries(
	options: { path?: string; env?: NodeJS.ProcessEnv; limit?: number } = {},
): GatewayAuditEntry[] {
	const auditPath = options.path ?? resolveAuditPath(options.env);
	let text: string;
	try {
		text = fs.readFileSync(auditPath, "utf8");
	} catch {
		return [];
	}
	const records: GatewayAuditEntry[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			records.push(JSON.parse(trimmed) as GatewayAuditEntry);
		} catch {
			// Skip corrupted lines rather than failing the whole read.
		}
	}
	const limit = options.limit ?? 100;
	return limit > 0 ? records.slice(-limit) : records;
}

/** Approval-only view kept backward compatible for existing callers/tests. */
export function readAuditRecords(
	options: { path?: string; env?: NodeJS.ProcessEnv; limit?: number } = {},
): GatewayAuditRecord[] {
	const limit = options.limit ?? 100;
	// Fetch all entries first so `limit` counts approval records, not control events.
	const entries = readAuditEntries({ ...options, limit: 0 });
	const records = entries.filter(
		(entry): entry is GatewayAuditRecord => !isModeAuditRecord(entry),
	);
	return limit > 0 ? records.slice(-limit) : records;
}
