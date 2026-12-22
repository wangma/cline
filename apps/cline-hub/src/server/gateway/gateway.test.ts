import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ParsedCommand } from "../approval-policy";
import {
	defaultGatewayConfig,
	GatewayRuntime,
	type GatewayRuntimeOptions,
	type JudgeOutcome,
	readAuditRecords,
	runJudge,
} from "./index";
import type { EnvironmentProbeResult, GatewayContext } from "./types";

const context: GatewayContext = {
	platform: "linux",
	sessionId: "s1",
	workspaceRoot: "/workspace/project",
	cwd: "/workspace/project",
	homeDir: "/home/dev",
};

const okProbe = (): EnvironmentProbeResult => ({
	timestamp: "2026-01-01T00:00:00.000Z",
	ok: true,
	targetPath: context.workspaceRoot,
	diskFreePercent: 50,
	memoryFreePercent: 50,
	reasons: [],
});

const failProbe = (): EnvironmentProbeResult => ({
	timestamp: "2026-01-01T00:00:00.000Z",
	ok: false,
	targetPath: context.workspaceRoot,
	reasons: ["disk free 2% is below the configured minimum 10%"],
});

const shell = (command: string): ParsedCommand => ({ kind: "shell", command });

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-runtime-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function runtimeWith(
	configOverrides: Partial<ReturnType<typeof defaultGatewayConfig>> = {},
	options: GatewayRuntimeOptions = {},
): GatewayRuntime {
	return new GatewayRuntime({
		config: { ...defaultGatewayConfig(), enabled: true, ...configOverrides },
		audit: false,
		ticketStorePath: null,
		probe: okProbe,
		...options,
	});
}

const stubJudge = (outcome: JudgeOutcome): typeof runJudge =>
	(async () => outcome) as unknown as typeof runJudge;

describe("GatewayRuntime.evaluate", () => {
	it("defers to the existing approval flow when disabled", async () => {
		const runtime = new GatewayRuntime({
			config: defaultGatewayConfig(),
			audit: false,
			ticketStorePath: null,
		});
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(evaluation.verdict.origin).toBe("default");
		expect(
			evaluation.verdict.reasons.some((reason) =>
				reason.includes("gateway disabled"),
			),
		).toBe(true);
	});

	it("auto-allows read-only commands after a healthy probe", async () => {
		const runtime = runtimeWith();
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls -la")],
			context,
		});
		expect(["allow", "allow_with_constraints"]).toContain(
			evaluation.verdict.decision,
		);
		expect(evaluation.verdict.origin).toBe("mode");
		expect(evaluation.environment?.ok).toBe(true);
	});

	it("blocks auto-approval when the environment probe fails", async () => {
		const runtime = runtimeWith({}, { probe: failProbe });
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls -la")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(
			evaluation.verdict.reasons.some((reason) =>
				reason.includes("environment guard"),
			),
		).toBe(true);
	});

	it("asks a human for L3 elevated commands", async () => {
		const runtime = runtimeWith();
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("sudo apt-get update")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(evaluation.verdict.origin).toBe("rule");
	});

	it("denies commands matching operator deny patterns", async () => {
		const runtime = runtimeWith({ denyPatterns: [/npm\s+publish/] });
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("npm publish")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("deny");
		expect(evaluation.verdict.ruleId).toBe("deny-1");
	});

	it("denies L4 forbidden commands", async () => {
		const runtime = runtimeWith();
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell(":(){ :|:& };:")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("deny");
		expect(evaluation.verdict.level).toBe("L4");
	});

	it("honors operator allow rules for gray-zone commands", async () => {
		const runtime = runtimeWith({
			allowRules: [
				{
					id: "allow-build",
					pattern: /^make build$/,
					reason: "standard build",
					level: "L2",
				},
			],
		});
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("make build")],
			context,
		});
		expect(["allow", "allow_with_constraints"]).toContain(
			evaluation.verdict.decision,
		);
		expect(evaluation.verdict.ruleId).toBe("allow-build");
	});

	it("asks a human for gray-zone commands when the judge is off", async () => {
		const runtime = runtimeWith();
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("echo $(whoami)")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(evaluation.verdict.gray).toBeDefined();
	});

	it("keeps human approval in shadow mode but records the judge suggestion", async () => {
		const runtime = runtimeWith(
			{ judge: { ...defaultGatewayConfig().judge, stage: "shadow" } },
			{
				judge: stubJudge({
					stage: "shadow",
					called: true,
					model: "stub",
					decision: "allow",
					confidence: 0.99,
				}),
			},
		);
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("echo $(whoami)")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(evaluation.verdict.judge?.decision).toBe("allow");
		expect(
			evaluation.verdict.reasons.some((reason) => reason.includes("shadow")),
		).toBe(true);
	});

	it("auto-allows gray-zone commands when the judge is confident in assist mode", async () => {
		const runtime = runtimeWith(
			{ judge: { ...defaultGatewayConfig().judge, stage: "assist" } },
			{
				judge: stubJudge({
					stage: "assist",
					called: true,
					model: "stub",
					decision: "allow",
					confidence: 0.95,
					reason: "safe read-only substitution",
				}),
			},
		);
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("echo $(whoami)")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("allow");
		expect(evaluation.verdict.origin).toBe("judge");
		expect(evaluation.verdict.judge?.decision).toBe("allow");
	});

	it("fails closed when the judge errors", async () => {
		const runtime = runtimeWith(
			{ judge: { ...defaultGatewayConfig().judge, stage: "auto" } },
			{
				judge: stubJudge({
					stage: "auto",
					called: true,
					model: "stub",
					error: "ECONNREFUSED",
				}),
			},
		);
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("echo $(whoami)")],
			context,
		});
		expect(evaluation.verdict.decision).toBe("ask_human");
		expect(
			evaluation.verdict.reasons.some((reason) =>
				reason.includes("judge failed"),
			),
		).toBe(true);
	});

	it("reuses approval tickets for the same gray-zone command", async () => {
		const runtime = runtimeWith();
		const command = "echo $(whoami)";
		runtime.createTicket({
			sessionId: "s1",
			command,
			level: "L2",
			reason: "approved by operator",
		});
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell(command)],
			context,
		});
		expect(evaluation.verdict.decision).toBe("allow");
		expect(evaluation.verdict.origin).toBe("ticket");
		expect(evaluation.verdict.ticketId).toBeTruthy();
	});

	it("never creates tickets for L3 commands", () => {
		const runtime = runtimeWith();
		expect(
			runtime.createTicket({
				sessionId: "s1",
				command: "sudo whoami",
				level: "L3",
				reason: "no",
			}),
		).toBeUndefined();
	});

	it("enforces the per-session command limit", async () => {
		const runtime = runtimeWith({
			limits: { ...defaultGatewayConfig().limits, maxCommandsPerSession: 1 },
		});
		const first = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls")],
			context,
		});
		const second = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls")],
			context,
		});
		expect(first.verdict.decision).toBe("allow");
		expect(second.verdict.decision).toBe("ask_human");
		expect(
			second.verdict.reasons.some((reason) =>
				reason.includes("session command limit"),
			),
		).toBe(true);
	});

	it("writes redacted audit records when auditing is enabled", async () => {
		const dir = tempDir();
		const auditPath = path.join(dir, "audit.jsonl");
		const runtime = runtimeWith({}, { audit: true, auditPath });
		const command =
			"curl -H 'Authorization: Bearer aaaaaaaa' https://example.com";
		const evaluation = await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell(command)],
			context,
		});
		runtime.recordAudit({
			id: "a1",
			timestamp: "2026-01-01T00:00:00.000Z",
			sessionId: "s1",
			platform: "linux",
			toolName: "run_commands",
			workspaceRoot: context.workspaceRoot,
			cwd: context.cwd,
			approvalMode: "safe-commands",
			level: evaluation.verdict.level,
			decision: evaluation.verdict.decision,
			finalDecision: evaluation.verdict.decision,
			resolution: "auto_allow",
			resolvedBy: "gateway",
			reasons: evaluation.verdict.reasons,
			constraints: evaluation.verdict.constraints,
			rollback: evaluation.verdict.rollback,
			categories: evaluation.verdict.categories,
			origin: evaluation.verdict.origin,
			commands: [command],
		});
		const records = readAuditRecords({ path: auditPath });
		expect(records).toHaveLength(1);
		expect(records[0]?.commands[0]).not.toContain("abcdefgh123456");
	});

	it("reports runtime status", async () => {
		const runtime = runtimeWith({
			judge: { ...defaultGatewayConfig().judge, stage: "shadow" },
		});
		await runtime.evaluate({
			sessionId: "s1",
			approvalMode: "safe-commands",
			commands: [shell("ls")],
			context,
		});
		const status = runtime.status();
		expect(status.enabled).toBe(true);
		expect(status.judgeStage).toBe("shadow");
		expect(status.commandsInSession.s1).toBe(1);
		expect(status.environment?.ok).toBe(true);
	});
});
