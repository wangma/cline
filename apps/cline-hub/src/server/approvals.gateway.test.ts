import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "@cline/shared";
import { afterEach, describe, expect, it } from "vitest";
import { configureActivityLog, resetActivityLog } from "./activity-log";
import {
	handleToolApprovalResponse,
	requestToolApprovalFromWebview,
} from "./approvals";
import {
	defaultGatewayConfig,
	GatewayRuntime,
	readAuditRecords,
	setGatewayRuntime,
} from "./gateway";
import { HubContext } from "./state";
import type { BrowserPeer, TrackedSession } from "./types";

const tempDirs: string[] = [];

function setupRuntime(
	configOverrides: Partial<ReturnType<typeof defaultGatewayConfig>> = {},
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "approvals-gateway-"));
	tempDirs.push(dir);
	const runtime = new GatewayRuntime({
		config: { ...defaultGatewayConfig(), enabled: true, ...configOverrides },
		audit: true,
		auditPath: path.join(dir, "audit.jsonl"),
		ticketStorePath: path.join(dir, "tickets.json"),
		statePath: null,
		probe: () => ({
			timestamp: "2026-01-01T00:00:00.000Z",
			ok: true,
			targetPath: "/workspace",
			diskFreePercent: 50,
			memoryFreePercent: 50,
			reasons: [],
		}),
	});
	setGatewayRuntime(runtime);
	return { runtime, dir };
}

afterEach(() => {
	resetActivityLog();
	setGatewayRuntime(
		new GatewayRuntime({
			config: defaultGatewayConfig(),
			audit: false,
			ticketStorePath: null,
			statePath: null,
		}),
	);
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function trackedSession(
	approvalMode:
		| "manual"
		| "safe-commands"
		| "non-command"
		| "all-except-risky" = "safe-commands",
): TrackedSession {
	return {
		sessionId: "s1",
		status: "running",
		title: "demo",
		workspaceRoot: "/workspace",
		createdAt: 1,
		updatedAt: 1,
		agentCount: 1,
		participantCount: 1,
		approvalMode,
	};
}

function commandRequest(commands: string[]): ToolApprovalRequest {
	return {
		sessionId: "s1",
		agentId: "agent-1",
		conversationId: "conv-1",
		iteration: 1,
		toolCallId: "call-1",
		toolName: "run_commands",
		input: { commands },
		policy: { autoApprove: false },
	};
}

function attachPeer(ctx: HubContext): Record<string, unknown>[] {
	const sent: Record<string, unknown>[] = [];
	const peer = {
		socket: {
			send(data: string) {
				sent.push(JSON.parse(data) as Record<string, unknown>);
			},
		},
		displayName: "test-peer",
		selectedSessionId: "s1",
		sending: false,
	} as unknown as BrowserPeer;
	ctx.peers.add(peer);
	return sent;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("gateway-wired approvals", () => {
	it("auto-approves L1 commands through the gateway and audits the decision", async () => {
		const { runtime } = setupRuntime();
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession());

		const result = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		expect(result.approved).toBe(true);
		expect(result.reason).toContain("approval gateway");
		expect(ctx.pendingToolApprovals.size).toBe(0);
		expect(ctx.events[0]?.title).toBe("Command auto-approved by gateway");

		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			sessionId: "s1",
			toolName: "run_commands",
			finalDecision: "allow",
			resolution: "auto_allow",
			resolvedBy: "gateway",
		});
	});

	it("blocks denied commands without asking a peer and audits the block", async () => {
		const { runtime } = setupRuntime();
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession());
		const sent = attachPeer(ctx);

		const result = await requestToolApprovalFromWebview(
			ctx,
			commandRequest([":(){ :|:& };:"]),
		);
		expect(result.approved).toBe(false);
		expect(result.reason).toContain("Blocked by approval gateway");
		expect(
			sent.find((message) => message.type === "approval_request"),
		).toBeUndefined();

		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			finalDecision: "deny",
			resolution: "blocked",
			resolvedBy: "gateway",
		});
	});

	it("asks a human for gray-zone commands and remembers tickets on approval", async () => {
		const { runtime } = setupRuntime();
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession());
		const sent = attachPeer(ctx);

		const pending = requestToolApprovalFromWebview(
			ctx,
			commandRequest(["echo $(whoami)"]),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request?.gateway).toMatchObject({
			decision: "ask_human",
			level: "L2",
		});

		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: true,
			remember: true,
		});
		await expect(pending).resolves.toMatchObject({ approved: true });

		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records[0]).toMatchObject({
			resolution: "human_approved",
			resolvedBy: "peer",
		});
		expect(records.some((record) => record.ticketId)).toBe(true);
		expect(runtime.tickets.counts().active).toBe(1);
	});

	it("still requires manual approval in manual mode even when the gateway would allow", async () => {
		const { runtime } = setupRuntime();
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("manual"));
		const sent = attachPeer(ctx);

		const pending = requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toBeTruthy();
		expect(request?.gateway).toBeDefined();

		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: true,
		});
		await expect(pending).resolves.toMatchObject({ approved: true });
		expect(runtime.tickets.counts().active).toBe(0);
	});

	it("records gateway approvals and human resolutions in the daily activity log", async () => {
		const { dir } = setupRuntime();
		const activityDir = path.join(dir, "activity");
		configureActivityLog({
			enabled: true,
			dir: activityDir,
			now: () => new Date(2026, 11, 22, 14, 32, 5),
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("all-except-risky"));

		const auto = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		expect(auto.approved).toBe(true);

		const sent = attachPeer(ctx);
		const pending = requestToolApprovalFromWebview(
			ctx,
			commandRequest(["echo $(whoami)"]),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: true,
		});
		await expect(pending).resolves.toMatchObject({ approved: true });

		const text = fs.readFileSync(
			path.join(activityDir, "2026-12-22.md"),
			"utf8",
		);
		expect(text).toContain("# 2026-12-22 审批与命令执行记录");
		expect(text).toContain("网关：已启用");
		expect(text).toContain("resolution=`auto_allow`");
		expect(text).toContain("`ls -la`");
		expect(text).toContain("[审批] ⏳ 审批请求 · 等待人工审批");
		expect(text).toContain("resolution=`human_approved`");
		expect(text).toContain("`echo $(whoami)`");
	});

	it("off mode uses only the legacy approval policy and logs legacy decisions", async () => {
		const { runtime, dir } = setupRuntime();
		runtime.setMode("off", { updatedBy: "mobile" });
		const activityDir = path.join(dir, "activity");
		configureActivityLog({
			enabled: true,
			dir: activityDir,
			now: () => new Date(2026, 11, 22, 15, 0, 0),
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("all-except-risky"));

		const result = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		expect(result.approved).toBe(true);
		expect(result.reason).toContain("all-except-risky");
		expect(ctx.events[0]?.title).toBe("Tool auto-approved");
		expect(readAuditRecords({ path: runtime.auditPath })).toHaveLength(0);
		const text = fs.readFileSync(
			path.join(activityDir, "2026-12-22.md"),
			"utf8",
		);
		expect(text).toContain("网关：未启用（回退到旧版 approval-policy）");
		expect(text).toContain("模式 `off`");
		expect(text).toContain("旧版策略判定：`allow`");
	});

	it("shadow mode keeps legacy behavior and hides the counterfactual verdict from the phone", async () => {
		const { runtime } = setupRuntime();
		runtime.setMode("shadow", { updatedBy: "mobile" });
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("safe-commands"));
		const sent = attachPeer(ctx);

		const pending = requestToolApprovalFromWebview(
			ctx,
			commandRequest(["echo $(whoami)"]),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toBeTruthy();
		expect(request?.gateway).toBeUndefined();
		const stored = ctx.pendingToolApprovals.get(String(request?.approvalId));
		expect(stored?.gateway?.shadow).toBe(true);
		expect(stored?.gateway?.verdict.decision).toBe("ask_human");

		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: true,
			remember: true,
		});
		await expect(pending).resolves.toMatchObject({ approved: true });

		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			mode: "shadow",
			shadow: true,
			legacyDecision: "ask_human",
			decision: "ask_human",
			finalDecision: "allow",
			resolution: "human_approved",
			resolvedBy: "peer",
		});
		expect(runtime.tickets.counts().active).toBe(0);
		expect(runtime.status().commandsInSession.s1).toBeUndefined();
	});

	it("shadow mode records legacy auto-approvals without changing behavior", async () => {
		const { runtime, dir } = setupRuntime();
		runtime.setMode("shadow", { updatedBy: "mobile" });
		const activityDir = path.join(dir, "activity-shadow");
		configureActivityLog({
			enabled: true,
			dir: activityDir,
			now: () => new Date(2026, 11, 22, 15, 5, 0),
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("all-except-risky"));

		const result = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		expect(result.approved).toBe(true);
		expect(result.reason).toContain("all-except-risky");
		expect(ctx.events[0]?.title).toBe("Tool auto-approved");

		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			mode: "shadow",
			shadow: true,
			legacyDecision: "allow",
			decision: "allow",
			finalDecision: "allow",
			resolution: "auto_allow",
			resolvedBy: "hub",
		});
		const text = fs.readFileSync(
			path.join(activityDir, "2026-12-22.md"),
			"utf8",
		);
		expect(text).toContain("网关：shadow（仅观察，不改变实际审批）");
		expect(text).toContain("模式 `shadow`");
		expect(text).toContain("网关反事实决策（不生效）：`allow`");
		expect(text).toContain("旧版策略判定：`allow`");
	});

	it("records mode, experiment group, and config version on active audits", async () => {
		const { runtime } = setupRuntime();
		runtime.setMode("active", {
			experimentGroup: "treatment-a",
			updatedBy: "mobile",
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("safe-commands"));

		const result = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["ls -la"]),
		);
		expect(result.approved).toBe(true);
		const records = readAuditRecords({ path: runtime.auditPath });
		expect(records[0]).toMatchObject({
			mode: "active",
			experimentGroup: "treatment-a",
			configVersion: 1,
			legacyDecision: "allow",
			finalDecision: "allow",
			resolution: "auto_allow",
		});
	});

	it("switches modes immediately at runtime", async () => {
		const { runtime } = setupRuntime({
			allowRules: [
				{
					id: "allow-make",
					pattern: /^make build$/,
					reason: "standard build",
					level: "L1",
				},
			],
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("safe-commands"));
		runtime.setMode("active", { updatedBy: "mobile" });
		const active = await requestToolApprovalFromWebview(
			ctx,
			commandRequest(["make build"]),
		);
		expect(active.approved).toBe(true);
		expect(active.reason).toContain("approval gateway");

		runtime.setMode("off", { updatedBy: "mobile" });
		const sent = attachPeer(ctx);
		const pending = requestToolApprovalFromWebview(
			ctx,
			commandRequest(["make build"]),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toBeTruthy();
		expect(request?.gateway).toBeUndefined();
		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: false,
		});
		await expect(pending).resolves.toMatchObject({ approved: false });
	});
});
