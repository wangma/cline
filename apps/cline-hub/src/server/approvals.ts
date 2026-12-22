import { homedir } from "node:os";
import type { ToolApprovalRequest, ToolApprovalResult } from "@cline/shared";
import type {
	WebviewGatewaySummary,
	WebviewInboundMessage,
} from "../webview-protocol";
import {
	type ActivityLogSessionInfo,
	logApprovalActivity,
} from "./activity-log";
import {
	type ApprovalMode,
	extractRunCommands,
	type ParsedCommand,
	parseApprovalMode,
	shouldAutoApproveTool,
} from "./approval-policy";
import {
	buildGatewayAuditRecord,
	type GatewayAuditRecord,
	type GatewayContext,
	type GatewayEvaluation,
	type GatewayMode,
	type GatewayRuntime,
	getGatewayRuntime,
	mergeClassifications,
} from "./gateway";
import { analyzeShell } from "./gateway/shell";
import type { HubContext } from "./state";
import { broadcastHubState } from "./state-payloads";
import type { PendingApprovalActivity, PendingToolApproval } from "./types";

function commandText(command: ParsedCommand): string {
	return command.kind === "shell"
		? command.command
		: [command.command, ...command.args].join(" ");
}

function executableOf(command: string): string {
	return command.trim().split(/\s+/)[0] ?? "";
}

function toWebviewGatewaySummary(
	verdict: GatewayEvaluation["verdict"],
): WebviewGatewaySummary {
	return {
		level: verdict.level,
		decision: verdict.decision,
		origin: verdict.origin,
		reasons: [...verdict.reasons],
		constraints: verdict.constraints.map((constraint) => ({
			kind: constraint.kind,
			detail: constraint.detail,
		})),
		...(verdict.rollback ? { rollback: verdict.rollback } : {}),
		categories: [...verdict.categories],
		...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
		...(verdict.gray ? { gray: { reason: verdict.gray.reason } } : {}),
		...(verdict.judge
			? {
					judge: {
						stage: verdict.judge.stage,
						...(verdict.judge.decision
							? { decision: verdict.judge.decision }
							: {}),
						...(verdict.judge.confidence !== undefined
							? { confidence: verdict.judge.confidence }
							: {}),
						...(verdict.judge.reason ? { reason: verdict.judge.reason } : {}),
						...(verdict.judge.error ? { error: verdict.judge.error } : {}),
					},
				}
			: {}),
	};
}

function buildGatewayContext(
	sessionId: string,
	workspaceRoot: string,
	cwd: string,
): GatewayContext {
	return {
		platform: process.platform,
		sessionId,
		workspaceRoot,
		cwd,
		homeDir: homedir(),
	};
}

function buildActivitySession(
	ctx: HubContext,
	sessionId: string,
	workspaceRoot: string,
	cwd?: string,
): ActivityLogSessionInfo {
	const tracked = ctx.sessions.get(sessionId);
	return {
		sessionId,
		...(tracked?.title ? { title: tracked.title } : {}),
		workspaceRoot,
		...(cwd ? { cwd } : {}),
	};
}

function scheduleAcceptanceIfDue(
	ctx: HubContext,
	runtime: GatewayRuntime,
	sessionId: string,
	workspaceRoot: string,
): void {
	if (runtime.config.acceptanceChecks.length === 0) return;
	const every = runtime.config.limits.acceptanceEveryCommands;
	if (!every || every <= 0) return;
	const count = runtime.status().commandsInSession[sessionId] ?? 0;
	if (count === 0 || count % every !== 0) return;
	void runtime
		.runAcceptance(workspaceRoot)
		.then((result) => {
			ctx.pushEvent(
				result.ok ? "Acceptance checks passed" : "Acceptance checks failed",
				result.ok
					? `${result.checks.length} acceptance check(s) passed`
					: (result.reason ?? "one or more acceptance checks failed"),
				result.ok ? "info" : "warn",
			);
			broadcastHubState(ctx);
		})
		.catch(() => {
			// Acceptance runs are best-effort and never block approvals.
		});
}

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

export interface ResolveToolApprovalOptions {
	resolution?: GatewayAuditRecord["resolution"];
	resolvedBy?: GatewayAuditRecord["resolvedBy"];
	remember?: boolean;
}

function recordResolvedGatewayApproval(
	pending: PendingToolApproval,
	result: ToolApprovalResult,
	options: ResolveToolApprovalOptions,
): void {
	const gateway = pending.gateway;
	if (!gateway) return;
	const runtime = getGatewayRuntime();
	const resolution =
		options.resolution ?? (result.approved ? "human_approved" : "human_denied");
	const resolvedBy = options.resolvedBy ?? "peer";
	const finalDecision = result.approved
		? !gateway.shadow && gateway.verdict.constraints.length > 0
			? "allow_with_constraints"
			: "allow"
		: "deny";
	const auditBase = {
		sessionId: pending.sessionId,
		platform: gateway.platform,
		toolName: gateway.toolName,
		workspaceRoot: gateway.workspaceRoot,
		cwd: gateway.cwd,
		approvalMode: gateway.approvalMode,
		mode: gateway.mode,
		experimentGroup: gateway.experimentGroup,
		configVersion: gateway.configVersion,
		legacyDecision: gateway.legacyDecision,
		...(gateway.legacyReason ? { legacyReason: gateway.legacyReason } : {}),
		...(gateway.shadow ? { shadow: true } : {}),
		verdict: gateway.verdict,
		commands: gateway.commands,
		...(gateway.segments ? { segments: gateway.segments } : {}),
	};
	let ticketId: string | undefined;
	if (result.approved && options.remember && !gateway.shadow) {
		for (const command of gateway.commands) {
			const ticket = runtime.createTicket({
				sessionId: pending.sessionId,
				command,
				level: gateway.verdict.level,
				reason: "approved in Cline Hub with remember",
			});
			if (ticket && !ticketId) ticketId = ticket.id;
		}
		if (ticketId) {
			runtime.recordAudit(
				buildGatewayAuditRecord({
					...auditBase,
					finalDecision,
					resolution: "human_approved",
					resolvedBy,
					waitMs: Math.max(0, Date.now() - pending.createdAt),
					ticketId,
				}),
			);
			return;
		}
	}
	runtime.recordAudit(
		buildGatewayAuditRecord({
			...auditBase,
			finalDecision,
			resolution,
			resolvedBy,
			waitMs: Math.max(0, Date.now() - pending.createdAt),
		}),
	);
}

function recordResolvedApprovalActivity(
	pending: PendingToolApproval,
	result: ToolApprovalResult,
	options: ResolveToolApprovalOptions,
): void {
	const activity = pending.activity;
	if (!activity) return;
	const resolution =
		options.resolution ?? (result.approved ? "human_approved" : "human_denied");
	const resolvedBy = options.resolvedBy ?? "peer";
	const finalDecision = result.approved
		? !activity.shadow &&
			activity.verdict &&
			activity.verdict.constraints.length > 0
			? "allow_with_constraints"
			: "allow"
		: "deny";
	logApprovalActivity({
		...activity,
		status: "decided",
		approved: result.approved,
		finalDecision,
		resolution,
		resolvedBy,
		waitMs: Math.max(0, Date.now() - pending.createdAt),
		...(result.reason ? { reason: result.reason } : {}),
	});
}

export function resolveToolApproval(
	ctx: HubContext,
	approvalId: string,
	result: ToolApprovalResult,
	options: ResolveToolApprovalOptions = {},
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
	try {
		recordResolvedGatewayApproval(pending, result, options);
	} catch (error) {
		console.warn(
			`[gateway] failed to record approval audit: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	try {
		recordResolvedApprovalActivity(pending, result, options);
	} catch (error) {
		console.warn(
			`[activity-log] failed to record approval result: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
	if (pending.gateway && !pending.gateway.shadow) {
		if (result.approved) {
			scheduleAcceptanceIfDue(
				ctx,
				getGatewayRuntime(),
				pending.sessionId,
				pending.gateway.workspaceRoot,
			);
		}
	}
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
			resolveToolApproval(
				ctx,
				approvalId,
				{ approved: false, reason },
				{ resolution: "cancelled", resolvedBy: "hub" },
			);
		}
	}
}

export function rejectAllPendingApprovals(
	ctx: HubContext,
	reason: string,
): void {
	for (const approvalId of [...ctx.pendingToolApprovals.keys()]) {
		resolveToolApproval(
			ctx,
			approvalId,
			{ approved: false, reason },
			{ resolution: "cancelled", resolvedBy: "hub" },
		);
	}
}

export function rejectOrphanedApprovals(ctx: HubContext): void {
	for (const [approvalId, pending] of [...ctx.pendingToolApprovals.entries()]) {
		if (!ctx.hasSelectedPeer(pending.sessionId)) {
			resolveToolApproval(
				ctx,
				approvalId,
				{
					approved: false,
					reason:
						"Cline Hub webview disconnected before approval was resolved.",
				},
				{ resolution: "offline", resolvedBy: "system" },
			);
		}
	}
}

export async function requestToolApprovalFromWebview(
	ctx: HubContext,
	request: ToolApprovalRequest,
): Promise<ToolApprovalResult> {
	const mode = await resolveSessionApprovalMode(ctx, request.sessionId);
	const runtime = getGatewayRuntime();
	const gatewayMode = runtime.mode;
	const experimentGroup = runtime.experimentGroup;
	const configVersion = runtime.configVersion;
	const legacyDecision = shouldAutoApproveTool(
		mode,
		request.toolName,
		request.input,
	);
	const legacyDecisionName = legacyDecision.autoApprove ? "allow" : "ask_human";
	const tracked = ctx.sessions.get(request.sessionId);
	const workspaceRoot =
		tracked?.workspaceRoot ||
		ctx.lastSessionContext?.workspaceRoot ||
		process.cwd();
	const cwd = tracked?.cwd || ctx.lastSessionContext?.cwd || workspaceRoot;
	const parsedCommands =
		request.toolName === "run_commands"
			? extractRunCommands(request.input)
			: null;
	const parsedCommandStrings = parsedCommands
		? parsedCommands.map(commandText)
		: [];
	const activityBase = {
		session: buildActivitySession(ctx, request.sessionId, workspaceRoot, cwd),
		toolName: request.toolName,
		toolCallId: request.toolCallId,
		approvalMode: mode,
		gatewayEnabled: gatewayMode !== "off",
		gatewayMode,
		experimentGroup,
		configVersion,
		legacyDecision: legacyDecisionName,
		...(legacyDecision.reason ? { legacyReason: legacyDecision.reason } : {}),
		commands: parsedCommandStrings,
		...(parsedCommandStrings.length === 0 ? { input: request.input } : {}),
	};
	let gateway:
		| {
				evaluation: GatewayEvaluation;
				commands: string[];
				approvalMode: ApprovalMode;
				mode: GatewayMode;
				experimentGroup: string;
				configVersion: number;
				legacyDecision: string;
				legacyReason?: string;
				shadow: boolean;
				toolName: string;
				platform: string;
				workspaceRoot: string;
				cwd: string;
				segments: Array<{
					raw: string;
					executable: string;
					level: GatewayEvaluation["verdict"]["level"];
					categories: string[];
				}>;
		  }
		| undefined;

	if (gatewayMode !== "off" && request.toolName === "run_commands") {
		const parsed = parsedCommands;
		if (parsed) {
			const platform = process.platform;
			const evaluation = await runtime.evaluate({
				sessionId: request.sessionId,
				approvalMode: mode,
				commands: parsed,
				toolName: request.toolName,
				context: buildGatewayContext(request.sessionId, workspaceRoot, cwd),
			});
			const commands = parsedCommandStrings;
			let segmentOffset = 0;
			const segments = parsed.map((command, index) => {
				const raw = commands[index] ?? "";
				const segmentCount =
					command.kind === "shell"
						? analyzeShell(command.command).segments.length
						: 1;
				const slice = evaluation.segmentClassifications.slice(
					segmentOffset,
					segmentOffset + segmentCount,
				);
				segmentOffset += segmentCount;
				const segmentClassification =
					slice.length > 0
						? mergeClassifications(slice)
						: evaluation.classification;
				return {
					raw,
					executable: executableOf(raw),
					level: segmentClassification.level,
					categories: [...segmentClassification.categories],
				};
			});
			const { verdict } = evaluation;
			// Re-check the live mode after an async (possibly judge) evaluation:
			// an emergency switch to off/shadow must not apply active enforcement.
			const activeEnforcement =
				gatewayMode === "active" && runtime.mode === "active";
			const shadow = !activeEnforcement;
			const gatewayBase = {
				evaluation,
				commands,
				approvalMode: mode,
				mode: gatewayMode,
				experimentGroup,
				configVersion,
				legacyDecision: legacyDecisionName,
				...(legacyDecision.reason
					? { legacyReason: legacyDecision.reason }
					: {}),
				shadow,
				toolName: request.toolName,
				platform,
				workspaceRoot,
				cwd,
				segments,
			};
			if (activeEnforcement) {
				const auditBase = {
					sessionId: request.sessionId,
					platform,
					toolName: request.toolName,
					workspaceRoot,
					cwd,
					approvalMode: mode,
					mode: gatewayMode,
					experimentGroup,
					configVersion,
					legacyDecision: legacyDecisionName,
					...(legacyDecision.reason
						? { legacyReason: legacyDecision.reason }
						: {}),
					verdict,
					commands,
					segments,
				};
				const resolvedBy =
					verdict.origin === "judge"
						? ("judge" as const)
						: ("gateway" as const);
				if (verdict.decision === "deny") {
					const resolution = evaluation.classification.forbidden
						? ("blocked" as const)
						: ("auto_deny" as const);
					try {
						runtime.recordAudit(
							buildGatewayAuditRecord({
								...auditBase,
								finalDecision: "deny",
								resolution,
								resolvedBy,
							}),
						);
					} catch {
						// Audit writes are best-effort.
					}
					logApprovalActivity({
						...activityBase,
						verdict,
						status: "decided",
						approved: false,
						finalDecision: "deny",
						resolution,
						resolvedBy,
						reason: `Blocked by approval gateway (${verdict.level}): ${
							verdict.reasons.join("; ") || "policy denied"
						}`,
					});
					ctx.pushEvent(
						"Command blocked by gateway",
						`${commands.join(" ; ")} (${verdict.level}): ${verdict.reasons.join("; ")}`,
						"warn",
					);
					broadcastHubState(ctx);
					return {
						approved: false,
						reason: `Blocked by approval gateway (${verdict.level}): ${
							verdict.reasons.join("; ") || "policy denied"
						}`,
					};
				}
				if (
					(verdict.decision === "allow" ||
						verdict.decision === "allow_with_constraints") &&
					mode !== "manual"
				) {
					try {
						runtime.recordAudit(
							buildGatewayAuditRecord({
								...auditBase,
								finalDecision: verdict.decision,
								resolution: "auto_allow",
								resolvedBy,
							}),
						);
					} catch {
						// Audit writes are best-effort.
					}
					logApprovalActivity({
						...activityBase,
						verdict,
						status: "decided",
						approved: true,
						finalDecision: verdict.decision,
						resolution: "auto_allow",
						resolvedBy,
						reason: `Auto-approved by approval gateway (${verdict.level}).`,
					});
					ctx.pushEvent(
						"Command auto-approved by gateway",
						`${request.toolName} auto-approved (${verdict.level}${
							verdict.constraints.length > 0
								? `, ${verdict.constraints.length} constraint(s)`
								: ""
						})`,
						"info",
					);
					broadcastHubState(ctx);
					console.info(
						`[gateway] auto-approved ${commands.join(" ; ")} for session ${request.sessionId} (${verdict.level})`,
					);
					scheduleAcceptanceIfDue(
						ctx,
						runtime,
						request.sessionId,
						workspaceRoot,
					);
					return {
						approved: true,
						reason: `Auto-approved by approval gateway (${verdict.level}).`,
					};
				}
			}
			gateway = gatewayBase;
		}
	}

	// Legacy policy still decides in off mode and as the control arm of shadow.
	if (!gateway || gateway.shadow) {
		if (legacyDecision.autoApprove) {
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
			logApprovalActivity({
				...activityBase,
				...(gateway ? { verdict: gateway.evaluation.verdict } : {}),
				...(gateway?.shadow ? { shadow: true } : {}),
				status: "decided",
				approved: true,
				finalDecision: "allow",
				resolution: "auto_allow",
				resolvedBy: "hub",
				reason: legacyDecision.reason,
			});
			if (gateway) {
				try {
					runtime.recordAudit(
						buildGatewayAuditRecord({
							sessionId: request.sessionId,
							platform: gateway.platform,
							toolName: gateway.toolName,
							workspaceRoot: gateway.workspaceRoot,
							cwd: gateway.cwd,
							approvalMode: mode,
							mode: gateway.mode,
							experimentGroup: gateway.experimentGroup,
							configVersion: gateway.configVersion,
							legacyDecision: gateway.legacyDecision,
							...(gateway.legacyReason
								? { legacyReason: gateway.legacyReason }
								: {}),
							shadow: gateway.shadow,
							verdict: gateway.evaluation.verdict,
							commands: gateway.commands,
							finalDecision: "allow",
							resolution: "auto_allow",
							resolvedBy: "hub",
							...(gateway.segments ? { segments: gateway.segments } : {}),
						}),
					);
				} catch {
					// Audit writes are best-effort.
				}
			}
			return {
				approved: true,
				reason: `Auto-approved by Cline Hub (${mode}).`,
			};
		}
	}
	if (!ctx.hasSelectedPeer(request.sessionId)) {
		if (gateway) {
			try {
				runtime.recordAudit(
					buildGatewayAuditRecord({
						sessionId: request.sessionId,
						platform: gateway.platform,
						toolName: gateway.toolName,
						workspaceRoot: gateway.workspaceRoot,
						cwd: gateway.cwd,
						approvalMode: gateway.approvalMode,
						mode: gateway.mode,
						experimentGroup: gateway.experimentGroup,
						configVersion: gateway.configVersion,
						legacyDecision: gateway.legacyDecision,
						...(gateway.legacyReason
							? { legacyReason: gateway.legacyReason }
							: {}),
						...(gateway.shadow ? { shadow: true } : {}),
						verdict: gateway.evaluation.verdict,
						commands: gateway.commands,
						finalDecision: "deny",
						resolution: "offline",
						resolvedBy: "hub",
						...(gateway.segments ? { segments: gateway.segments } : {}),
					}),
				);
			} catch {
				// Audit writes are best-effort.
			}
		}
		logApprovalActivity({
			...activityBase,
			...(gateway ? { verdict: gateway.evaluation.verdict } : {}),
			...(gateway?.shadow ? { shadow: true } : {}),
			status: "decided",
			approved: false,
			finalDecision: "deny",
			resolution: "offline",
			resolvedBy: "hub",
			reason: "No Cline Hub webview is attached to this session.",
		});
		return {
			approved: false,
			reason: "No Cline Hub webview is attached to this session.",
		};
	}

	const pendingActivity: PendingApprovalActivity = {
		...activityBase,
		...(gateway ? { verdict: gateway.evaluation.verdict } : {}),
		...(gateway?.shadow ? { shadow: true } : {}),
	};
	logApprovalActivity({
		...pendingActivity,
		status: "pending",
		resolution: "pending",
	});
	const approvalId = createApprovalId();
	ctx.pushEvent(
		"Tool approval requested",
		`${request.toolName} is waiting for approval`,
		"warn",
	);
	broadcastHubState(ctx);

	return new Promise((resolve) => {
		const timeout = setTimeout(() => {
			resolveToolApproval(
				ctx,
				approvalId,
				{
					approved: false,
					reason: "Tool approval request timed out.",
				},
				{ resolution: "timeout", resolvedBy: "hub" },
			);
		}, 10 * 60_000);
		ctx.pendingToolApprovals.set(approvalId, {
			sessionId: request.sessionId,
			resolve,
			timeout,
			createdAt: Date.now(),
			activity: pendingActivity,
			...(gateway
				? {
						gateway: {
							verdict: gateway.evaluation.verdict,
							commands: gateway.commands,
							approvalMode: gateway.approvalMode,
							mode: gateway.mode,
							experimentGroup: gateway.experimentGroup,
							configVersion: gateway.configVersion,
							legacyDecision: gateway.legacyDecision,
							...(gateway.legacyReason
								? { legacyReason: gateway.legacyReason }
								: {}),
							shadow: gateway.shadow,
							toolName: gateway.toolName,
							platform: gateway.platform,
							workspaceRoot: gateway.workspaceRoot,
							cwd: gateway.cwd,
							segments: gateway.segments,
						},
					}
				: {}),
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
			// Shadow verdicts stay on the PC so the human control arm is unbiased.
			...(gateway && !gateway.shadow
				? { gateway: toWebviewGatewaySummary(gateway.evaluation.verdict) }
				: {}),
		});
	});
}

export function handleToolApprovalResponse(
	ctx: HubContext,
	frame: Extract<WebviewInboundMessage, { type: "approval_response" }>,
): void {
	const approvalId = frame.approvalId.trim();
	if (!approvalId) return;
	const resolved = resolveToolApproval(
		ctx,
		approvalId,
		{
			approved: frame.approved,
			reason:
				frame.reason ??
				(frame.approved ? "Approved in Cline Hub." : "Rejected in Cline Hub."),
		},
		{ resolvedBy: "peer", remember: frame.remember === true },
	);
	if (!resolved) {
		console.warn(`Ignoring unknown tool approval response: ${approvalId}`);
	}
}
