import type { ToolApprovalRequest, ToolApprovalResult } from "@cline/shared";
import type { WebviewInboundMessage } from "../webview-protocol";
import {
	type ApprovalMode,
	parseApprovalMode,
	shouldAutoApproveTool,
} from "./approval-policy";
import type { HubContext } from "./state";
import { broadcastHubState } from "./state-payloads";

async function resolveSessionApprovalMode(
	ctx: HubContext,
	sessionId: string,
): Promise<ApprovalMode> {
	const tracked = ctx.sessions.get(sessionId);
	if (tracked?.approvalMode) return tracked.approvalMode;
	try {
		const session = await ctx.cline?.get(sessionId);
		const metadata =
			session?.metadata && typeof session.metadata === "object"
				? (session.metadata as Record<string, unknown>)
				: undefined;
		const mode = parseApprovalMode(metadata?.approvalMode);
		if (mode) {
			if (tracked) tracked.approvalMode = mode;
			return mode;
		}
	} catch {
		// Best-effort; fall back to manual approval.
	}
	return "manual";
}

function createApprovalId(): string {
	return `approval-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function resolveToolApproval(
	ctx: HubContext,
	approvalId: string,
	result: ToolApprovalResult,
): boolean {
	const pending = ctx.pendingToolApprovals.get(approvalId);
	if (!pending) return false;
	clearTimeout(pending.timeout);
	ctx.pendingToolApprovals.delete(approvalId);
	ctx.sendToSelectedPeers(pending.sessionId, {
		type: "approval_resolved",
		approvalId,
		approved: result.approved,
		reason: result.reason,
	});
	pending.resolve(result);
	return true;
}

export function rejectPendingApprovalsForSession(
	ctx: HubContext,
	sessionId: string,
	reason: string,
): void {
	for (const [approvalId, pending] of [...ctx.pendingToolApprovals.entries()]) {
		if (pending.sessionId === sessionId) {
			resolveToolApproval(ctx, approvalId, { approved: false, reason });
		}
	}
}

export function rejectAllPendingApprovals(
	ctx: HubContext,
	reason: string,
): void {
	for (const approvalId of [...ctx.pendingToolApprovals.keys()]) {
		resolveToolApproval(ctx, approvalId, { approved: false, reason });
	}
}

export function rejectOrphanedApprovals(ctx: HubContext): void {
	for (const [approvalId, pending] of [...ctx.pendingToolApprovals.entries()]) {
		if (!ctx.hasSelectedPeer(pending.sessionId)) {
			resolveToolApproval(ctx, approvalId, {
				approved: false,
				reason: "Cline Hub webview disconnected before approval was resolved.",
			});
		}
	}
}

export async function requestToolApprovalFromWebview(
	ctx: HubContext,
	request: ToolApprovalRequest,
): Promise<ToolApprovalResult> {
	const mode = await resolveSessionApprovalMode(ctx, request.sessionId);
	const decision = shouldAutoApproveTool(mode, request.toolName, request.input);
	if (decision.autoApprove) {
		// Auto-approve on the PC-side Hub so the session keeps running even when
		// the phone is offline. The phone only sees the resulting tool events.
		ctx.pushEvent(
			"Tool auto-approved",
			`${request.toolName} auto-approved (${mode})`,
			"info",
		);
		broadcastHubState(ctx);
		console.info(
			`[approval-policy] auto-approved ${request.toolName} for session ${request.sessionId} (${mode})`,
		);
		return {
			approved: true,
			reason: `Auto-approved by Cline Hub (${mode}).`,
		};
	}
	if (!ctx.hasSelectedPeer(request.sessionId)) {
		return {
			approved: false,
			reason: "No Cline Hub webview is attached to this session.",
		};
	}

	const approvalId = createApprovalId();
	ctx.pushEvent(
		"Tool approval requested",
		`${request.toolName} is waiting for approval`,
		"warn",
	);
	broadcastHubState(ctx);

	return new Promise((resolve) => {
		const timeout = setTimeout(() => {
			resolveToolApproval(ctx, approvalId, {
				approved: false,
				reason: "Tool approval request timed out.",
			});
		}, 10 * 60_000);
		ctx.pendingToolApprovals.set(approvalId, {
			sessionId: request.sessionId,
			resolve,
			timeout,
		});
		ctx.sendToSelectedPeers(request.sessionId, {
			type: "approval_request",
			approvalId,
			sessionId: request.sessionId,
			agentId: request.agentId,
			conversationId: request.conversationId,
			iteration: request.iteration,
			toolCallId: request.toolCallId,
			toolName: request.toolName,
			input: request.input,
			policy: request.policy as Record<string, unknown> | undefined,
		});
	});
}

export function handleToolApprovalResponse(
	ctx: HubContext,
	frame: Extract<WebviewInboundMessage, { type: "approval_response" }>,
): void {
	const approvalId = frame.approvalId.trim();
	if (!approvalId) return;
	const resolved = resolveToolApproval(ctx, approvalId, {
		approved: frame.approved,
		reason:
			frame.reason ??
			(frame.approved ? "Approved in Cline Hub." : "Rejected in Cline Hub."),
	});
	if (!resolved) {
		console.warn(`Ignoring unknown tool approval response: ${approvalId}`);
	}
}
