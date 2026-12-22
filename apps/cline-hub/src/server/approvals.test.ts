import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolApprovalRequest } from "@cline/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WebviewApprovalMode } from "../webview-protocol";
import { configureActivityLog, resetActivityLog } from "./activity-log";
import {
	handleToolApprovalResponse,
	requestToolApprovalFromWebview,
} from "./approvals";
import {
	defaultGatewayConfig,
	GatewayRuntime,
	setGatewayRuntime,
} from "./gateway";
import { HubContext } from "./state";
import type { BrowserPeer, TrackedSession } from "./types";

function trackedSession(approvalMode?: WebviewApprovalMode): TrackedSession {
	return {
		sessionId: "s1",
		status: "running",
		title: "demo",
		workspaceRoot: "/workspace",
		createdAt: 1,
		updatedAt: 1,
		agentCount: 1,
		participantCount: 1,
		...(approvalMode ? { approvalMode } : {}),
	};
}

function approvalRequest(
	overrides: Partial<ToolApprovalRequest> = {},
): ToolApprovalRequest {
	return {
		sessionId: "s1",
		agentId: "agent-1",
		conversationId: "conv-1",
		iteration: 1,
		toolCallId: "call-1",
		toolName: "read_file",
		input: { path: "README.md" },
		policy: { autoApprove: false },
		...overrides,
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
const tempDirs: string[] = [];

function resetDefaultRuntime(): void {
	setGatewayRuntime(
		new GatewayRuntime({
			config: defaultGatewayConfig(),
			audit: false,
			ticketStorePath: null,
			statePath: null,
		}),
	);
}

beforeEach(() => {
	resetDefaultRuntime();
});

afterEach(() => {
	resetActivityLog();
	resetDefaultRuntime();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("requestToolApprovalFromWebview approval modes", () => {
	it("manual mode still sends approval requests to attached peers", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("manual"));
		const sent = attachPeer(ctx);

		const pending = requestToolApprovalFromWebview(ctx, approvalRequest());
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toMatchObject({
			type: "approval_request",
			sessionId: "s1",
			toolName: "read_file",
		});
		expect(ctx.pendingToolApprovals.size).toBe(1);

		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: true,
		});
		await expect(pending).resolves.toMatchObject({ approved: true });
		expect(ctx.pendingToolApprovals.size).toBe(0);
	});

	it("manual mode rejects when no peer is attached", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("manual"));
		const result = await requestToolApprovalFromWebview(ctx, approvalRequest());
		expect(result.approved).toBe(false);
		expect(ctx.pendingToolApprovals.size).toBe(0);
	});

	it("non-command mode auto-approves non-command tools even offline", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("non-command"));
		const result = await requestToolApprovalFromWebview(
			ctx,
			approvalRequest({ toolName: "write_file", input: { path: "a.ts" } }),
		);
		expect(result).toMatchObject({ approved: true });
		expect(result.reason).toContain("non-command");
		expect(ctx.pendingToolApprovals.size).toBe(0);
		expect(ctx.events[0]?.title).toBe("Tool auto-approved");
	});

	it("non-command mode still asks for run_commands", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("non-command"));
		const sent = attachPeer(ctx);
		const pending = requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["ls"] },
			}),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toBeTruthy();
		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: false,
			reason: "not now",
		});
		await expect(pending).resolves.toMatchObject({
			approved: false,
			reason: "not now",
		});
	});

	it("safe-commands mode auto-approves read-only commands and asks for others", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("safe-commands"));
		const safe = await requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["git status", "ls -la"] },
			}),
		);
		expect(safe).toMatchObject({ approved: true });
		expect(safe.reason).toContain("safe-commands");

		const sent = attachPeer(ctx);
		const pending = requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["rm -rf build"] },
			}),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toMatchObject({ type: "approval_request" });
		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: false,
		});
		await expect(pending).resolves.toMatchObject({ approved: false });
	});

	it("all-except-risky auto-approves ordinary commands and asks for risky ones", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("all-except-risky"));
		const safe = await requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["npm test", "mkdir build"] },
			}),
		);
		expect(safe).toMatchObject({ approved: true });
		expect(safe.reason).toContain("all-except-risky");

		const sent = attachPeer(ctx);
		const pending = requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["git reset --hard HEAD~1"] },
			}),
		);
		await tick();
		const request = sent.find((message) => message.type === "approval_request");
		expect(request).toMatchObject({ type: "approval_request" });
		handleToolApprovalResponse(ctx, {
			type: "approval_response",
			approvalId: String(request?.approvalId),
			approved: false,
		});
		await expect(pending).resolves.toMatchObject({ approved: false });
	});

	it("falls back to session metadata when the tracked session has no mode", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession());
		(ctx as unknown as { cline: unknown }).cline = {
			async get() {
				return {
					sessionId: "s1",
					metadata: { approvalMode: "non-command" },
				};
			},
		};
		const result = await requestToolApprovalFromWebview(ctx, approvalRequest());
		expect(result).toMatchObject({ approved: true });
		expect(ctx.sessions.get("s1")?.approvalMode).toBe("non-command");
	});

	it("defaults to manual when no mode and no metadata are available", async () => {
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession());
		const result = await requestToolApprovalFromWebview(ctx, approvalRequest());
		expect(result.approved).toBe(false);
		expect(result.reason).toContain("No Cline Hub webview");
	});

	it("records legacy auto-approvals with the gateway-disabled marker", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "approvals-activity-"));
		tempDirs.push(dir);
		configureActivityLog({
			enabled: true,
			dir,
			now: () => new Date(2026, 11, 22, 14, 32, 5),
		});
		const ctx = new HubContext();
		ctx.sessions.set("s1", trackedSession("all-except-risky"));
		const result = await requestToolApprovalFromWebview(
			ctx,
			approvalRequest({
				toolName: "run_commands",
				input: { commands: ["ls -la"] },
			}),
		);
		expect(result.approved).toBe(true);
		const text = fs.readFileSync(path.join(dir, "2026-12-22.md"), "utf8");
		expect(text).toContain("网关：未启用（回退到旧版 approval-policy）");
		expect(text).toContain("`ls -la`");
		expect(text).toContain("resolvedBy=`hub`");
	});
});
