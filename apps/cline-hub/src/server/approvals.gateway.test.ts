import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "@cline/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
	defaultGatewayConfig,
	GatewayRuntime,
	readAuditRecords,
	setGatewayRuntime,
} from "./gateway";
import {
	handleToolApprovalResponse,
	requestToolApprovalFromWebview,
} from "./approvals";
import { HubContext } from "./state";
import type { BrowserPeer, TrackedSession } from "./types";

const tempDirs: string[] = [];

function setupRuntime(configOverrides: Partial<ReturnType<typeof defaultGatewayConfig>> = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "approvals-gateway-"));
	tempDirs.push(dir);
	const runtime = new GatewayRuntime({
		config: { ...defaultGatewayConfig(), enabled: true, ...configOverrides },
		audit: true,
		auditPath: path.join(dir, "audit.jsonl"),
		ticketStorePath: path.join(dir, "tickets.json"),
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
	setGatewayRuntime(
		new GatewayRuntime({
			config: defaultGatewayConfig(),
			audit: false,
			ticketStorePath: null,
		}),
	);
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function trackedSession(approvalMode: "manual" | "safe-commands" | "non-command" = "safe-commands"): TrackedSession {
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

		const result = await requestToolApprovalFromWebview(ctx, commandRequest(["ls -la"]));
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

		const result = await requestToolApprovalFromWebview(ctx, commandRequest([":(){ :|:& };:"]));
		expect(result.approved).toBe(false);
		expect(result.reason).toContain("Blocked by approval gateway");
		expect(sent.find((message) => message.type === "approval_request")).toBeUndefined();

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

		const pending = requestToolApprovalFromWebview(ctx, commandRequest(["echo $(whoami)"]));
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request?.gateway).toMatchObject({ decision: "ask_human", level: "L2" });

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

		const pending = requestToolApprovalFromWebview(ctx, commandRequest(["ls -la"]));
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
});
