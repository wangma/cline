import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendAuditRecord, readAuditRecords } from "./audit";
import { redactAuditRecord, redactSecrets } from "./redaction";
import type { GatewayAuditRecord } from "./types";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-audit-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function sampleRecord(overrides: Partial<GatewayAuditRecord> = {}): GatewayAuditRecord {
	return {
		id: "audit-1",
		timestamp: "2026-01-01T00:00:00.000Z",
		sessionId: "s1",
		platform: "linux",
		toolName: "run_commands",
		workspaceRoot: "/workspace",
		cwd: "/workspace",
		approvalMode: "safe-commands",
		level: "L2",
		decision: "ask_human",
		finalDecision: "allow",
		resolution: "human_approved",
		resolvedBy: "peer",
		reasons: ["gray-zone command"],
		constraints: [],
		rollback: "",
		categories: [],
		origin: "mode",
		commands: ["npm test"],
		...overrides,
	};
}

describe("gateway audit log", () => {
	it("appends redacted JSONL records and reads them back", () => {
		const auditPath = path.join(tempDir(), "audit.jsonl");
		const first = appendAuditRecord(
			sampleRecord({ commands: ["curl -H 'Authorization: Bearer aaaaaaaa' https://x"] }),
			{ path: auditPath },
		);
		const second = appendAuditRecord(
			sampleRecord({ id: "audit-2", commands: ["ls"] }),
			{ path: auditPath },
		);
		expect(first).toMatchObject({ ok: true, path: auditPath });
		expect(second).toMatchObject({ ok: true, path: auditPath });

		const records = readAuditRecords({ path: auditPath });
		expect(records).toHaveLength(2);
		expect(records[0]?.commands[0]).not.toContain("aaaaaaaa");
		expect(records[0]?.commands[0]).toContain("[REDACTED]");
		expect(records[1]?.id).toBe("audit-2");
	});

	it("returns an error instead of throwing when the path is unwritable", () => {
		const dir = tempDir();
		const unwritable = path.join(dir, "as-file");
		fs.mkdirSync(unwritable);
		const result = appendAuditRecord(sampleRecord(), { path: unwritable });
		expect(result.ok).toBe(false);
	});

	it("redacts common secret shapes", () => {
		expect(redactSecrets("password=hunter2")).toContain("[REDACTED]");
		expect(redactSecrets("uses sk-abcdefghijklmnop1234")).toContain(
			"[REDACTED_API_KEY]",
		);
		expect(redactSecrets("github_pat_" + "a".repeat(30))).toContain(
			"[REDACTED_GITHUB_TOKEN]",
		);
	});

	it("redacts audit command and reason fields", () => {
		const redacted = redactAuditRecord(
			sampleRecord({
				commands: ["mysql --password supersecret"],
				reasons: ["token: ghp_" + "b".repeat(30)],
			}),
		);
		expect(redacted.commands[0]).not.toContain("supersecret");
		expect(redacted.reasons[0]).not.toContain("ghp_");
	});
});
