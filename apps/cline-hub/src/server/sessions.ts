import process from "node:process";
import {
	type ClineCoreStartInput,
	type SessionRecord,
	SessionSource,
} from "@cline/core";
import type { MessageWithMetadata } from "@cline/llms";
import type { WebviewConfig, WebviewReasonLevel } from "../webview-protocol";
import {
	type ApprovalMode,
	parseApprovalMode,
} from "./approval-policy";
import { rejectPendingApprovalsForSession } from "./approvals";
import {
	type BackupSnapshotInfo,
	cleanupSnapshots,
	createWorkspaceSnapshot,
	discardSnapshot,
	renameSnapshotForSession,
	resolveBackupDir,
} from "./backups";
import { providerSettingsManager, workspaceRoot } from "./deps";
import {
	loadProviders,
	resolveBrowserDefaults,
	sendProviderCatalog,
} from "./providers";
import {
	mapHistoryToWebviewMessages,
	trackSession,
	webviewSessionsPayload,
} from "./session-mapping";
import type { HubContext } from "./state";
import { broadcastHubState, hubStatePayload } from "./state-payloads";
import type { BrowserPeer, SessionContext } from "./types";
import { asNumber, asString } from "./utils";

function toRuntimeReasoningOptions(
	reasonLevel?: WebviewReasonLevel,
): Pick<ClineCoreStartInput["config"], "reasoningEffort" | "thinking"> {
	if (reasonLevel === undefined) return {};
	if (reasonLevel === "none") return { thinking: false };
	return { thinking: true, reasoningEffort: reasonLevel };
}

function asWebviewReasonLevel(value: unknown): WebviewReasonLevel | undefined {
	return value === "none" ||
		value === "low" ||
		value === "medium" ||
		value === "high"
		? value
		: undefined;
}

// MVD: in-chat plan/act switch support (session runtime rebuild).
const SESSION_MODE_ABORT_POLL_MS = 250;
const SESSION_MODE_ABORT_WAIT_MS = 15_000;

function parseSessionMode(value: unknown): "act" | "plan" | undefined {
	return value === "plan" || value === "act" ? value : undefined;
}

function sessionModeFromMetadata(
	metadata: Record<string, unknown>,
): "act" | "plan" {
	return metadata.mode === "plan" ? "plan" : "act";
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSessionTurnEnd(
	ctx: HubContext,
	sessionId: string,
): Promise<boolean> {
	const deadline = Date.now() + SESSION_MODE_ABORT_WAIT_MS;
	while (Date.now() < deadline) {
		const session = await ctx.cline?.get(sessionId);
		if (!session || session.status !== "running") return true;
		await delay(SESSION_MODE_ABORT_POLL_MS);
	}
	return false;
}

export function resolveLaunchContext(
	ctx: HubContext,
	override?: Partial<SessionContext> & WebviewConfig,
): SessionContext {
	const providerId =
		override?.provider ??
		override?.providerId ??
		ctx.lastSessionContext?.providerId ??
		providerSettingsManager.getLastUsedProviderSettings()?.provider ??
		process.env.CLINE_PROVIDER?.trim() ??
		"";
	const modelId =
		override?.model ??
		override?.modelId ??
		ctx.lastSessionContext?.modelId ??
		providerSettingsManager.getLastUsedProviderSettings()?.model ??
		process.env.CLINE_MODEL?.trim() ??
		"";
	const root =
		override?.workspaceRoot ??
		ctx.lastSessionContext?.workspaceRoot ??
		workspaceRoot;
	if (!providerId || !modelId) {
		throw new Error(
			"No provider/model available. Start a session in another Cline client first, or set CLINE_PROVIDER and CLINE_MODEL.",
		);
	}
	return {
		workspaceRoot: root,
		cwd: override?.cwd ?? ctx.lastSessionContext?.cwd ?? root,
		providerId,
		modelId,
	};
}

function buildSessionStartInput(
	context: SessionContext,
	options?: {
		/** Reuse an existing session id (mode-switch runtime rebuild). */
		sessionId?: string;
		mode?: "act" | "plan";
		systemPrompt?: string;
		maxIterations?: number;
		reasonLevel?: WebviewReasonLevel;
		enableTools?: boolean;
		enableSpawn?: boolean;
		enableTeams?: boolean;
		autoApproveTools?: boolean;
		approvalMode?: ApprovalMode;
		teamName?: string;
		source?: SessionSource;
		sessionMetadata?: Record<string, unknown>;
		initialMessages?: MessageWithMetadata[];
	},
): ClineCoreStartInput {
	const mode = options?.mode === "plan" ? "plan" : "act";
	const reasoningOptions = toRuntimeReasoningOptions(options?.reasonLevel);
	// Any explicit approval mode (including "manual") must keep the SDK
	// autoApprove policy off so the Hub's approval callback sees every tool.
	// Only the legacy `autoApproveTools` path may opt into SDK-level approve.
	const approvalMode =
		options?.approvalMode === undefined
			? undefined
			: parseApprovalMode(options.approvalMode);
	const autoApproveTools =
		approvalMode === undefined ? options?.autoApproveTools : false;
	return {
		source: options?.source ?? SessionSource.WEB,
		interactive: true,
		config: {
			...(options?.sessionId ? { sessionId: options.sessionId } : {}),
			workspaceRoot: context.workspaceRoot,
			cwd: context.cwd,
			providerId: context.providerId,
			modelId: context.modelId,
			systemPrompt: options?.systemPrompt ?? "",
			mode,
			...reasoningOptions,
			maxIterations: options?.maxIterations,
			enableTools: options?.enableTools !== false,
			enableSpawnAgent: options?.enableSpawn !== false,
			enableAgentTeams: options?.enableTeams === true,
			teamName: options?.teamName ?? "cline-hub",
			missionLogIntervalSteps: 3,
			missionLogIntervalMs: 120000,
			checkpoint: { enabled: true },
		},
		sessionMetadata: {
			source: options?.source ?? SessionSource.WEB,
			mode,
			systemPrompt: options?.systemPrompt,
			maxIterations: options?.maxIterations,
			reasonLevel: options?.reasonLevel,
			autoApproveTools,
			...(approvalMode ? { approvalMode } : {}),
			...(options?.sessionMetadata ?? {}),
		},
		...(options?.initialMessages
			? { initialMessages: options.initialMessages }
			: {}),
		toolPolicies:
			autoApproveTools === false
				? { "*": { autoApprove: false } }
				: { "*": { autoApprove: true } },
	};
}

function buildStartInputFromSession(
	session: SessionRecord,
	options?: {
		sessionId?: string;
		mode?: "act" | "plan";
		sessionMetadata?: Record<string, unknown>;
		initialMessages?: MessageWithMetadata[];
	},
) {
	const metadata =
		session.metadata && typeof session.metadata === "object"
			? session.metadata
			: {};
	const mode =
		options?.mode ?? (metadata.mode === "plan" ? "plan" : "act");
	return buildSessionStartInput(
		{
			workspaceRoot: session.workspaceRoot,
			cwd: session.cwd,
			providerId: session.provider,
			modelId: session.model,
		},
		{
			sessionId: options?.sessionId,
			mode,
			systemPrompt: asString(metadata.systemPrompt),
			maxIterations: asNumber(metadata.maxIterations),
			reasonLevel: asWebviewReasonLevel(metadata.reasonLevel),
			enableTools: session.enableTools,
			enableSpawn: session.enableSpawn,
			enableTeams: session.enableTeams,
			approvalMode: parseApprovalMode(metadata.approvalMode),
			autoApproveTools:
				typeof metadata.autoApproveTools === "boolean"
					? metadata.autoApproveTools
					: undefined,
			teamName: session.teamName,
			source: session.source,
			sessionMetadata: { ...metadata, ...(options?.sessionMetadata ?? {}) },
			initialMessages: options?.initialMessages,
		},
	);
}

async function loadHistoryFor(
	ctx: HubContext,
	sessionId: string,
): Promise<unknown[]> {
	if (!ctx.cline) return [];
	try {
		return (await ctx.cline.readMessages(sessionId)) as unknown[];
	} catch (error) {
		console.warn(`readMessages(${sessionId}) failed:`, error);
		return [];
	}
}

export async function selectSession(
	ctx: HubContext,
	peer: BrowserPeer,
	sessionId: string,
): Promise<void> {
	peer.selectedSessionId = sessionId;
	const tracked = ctx.sessions.get(sessionId);
	const history = await loadHistoryFor(ctx, sessionId);
	ctx.send(peer, { type: "session_started", sessionId });
	ctx.send(peer, {
		type: "session_hydrated",
		sessionId,
		status: tracked?.status,
		providerId: tracked?.provider,
		modelId: tracked?.model,
		mode: tracked?.mode,
		approvalMode: tracked?.approvalMode,
		messages: mapHistoryToWebviewMessages(history),
	});
}

export async function createSession(
	ctx: HubContext,
	peer: BrowserPeer,
	prompt: string,
	config?: WebviewConfig,
	attachments?: { userImages?: string[] },
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	const context = resolveLaunchContext(ctx, config);
	const mode = config?.mode === "plan" ? "plan" : "act";
	let approvalMode: ApprovalMode | undefined;
	if (config?.approvalMode !== undefined) {
		approvalMode = parseApprovalMode(config.approvalMode);
		if (!approvalMode) {
			throw new Error(`Invalid approval mode: ${String(config.approvalMode)}`);
		}
	}

	// MVD G6/D10: snapshot the workspace before the task starts. The snapshot
	// runs asynchronously with size/time limits; failures are reported as a
	// backup_failed event and never block the task indefinitely.
	const backupStartedAt = Date.now();
	let snapshot: BackupSnapshotInfo | null = null;
	let backupError: string | null = null;
	try {
		const backupDir = resolveBackupDir();
		await cleanupSnapshots({ backupDir });
		snapshot = await createWorkspaceSnapshot(context.workspaceRoot, {
			backupDir,
			now: new Date(backupStartedAt),
		});
	} catch (error) {
		backupError = error instanceof Error ? error.message : String(error);
		console.warn(`[backups] pre-task snapshot failed: ${backupError}`);
	}

	let result: Awaited<ReturnType<typeof ctx.cline.start>>;
	try {
		result = await ctx.cline.start(
			buildSessionStartInput(context, {
				mode,
				systemPrompt: config?.systemPrompt,
				maxIterations: config?.maxIterations,
				reasonLevel: config?.reasonLevel,
				enableTools: config?.enableTools,
				enableSpawn: config?.enableSpawn,
				enableTeams: config?.enableTeams,
				autoApproveTools: config?.autoApproveTools,
				approvalMode,
			}),
		);
	} catch (error) {
		if (snapshot) await discardSnapshot(snapshot).catch(() => {});
		throw error;
	}

	if (snapshot) {
		try {
			snapshot = await renameSnapshotForSession(snapshot, result.sessionId);
		} catch (error) {
			console.warn(
				`[backups] could not rename snapshot for ${result.sessionId}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}
	const backupDurationMs = Date.now() - backupStartedAt;
	if (snapshot) {
		ctx.broadcast({
			type: "backup_event",
			event: "backup_created",
			sessionId: result.sessionId,
			archivePath: snapshot.archivePath,
			sha256Prefix: snapshot.sha256.slice(0, 16),
			bytes: snapshot.bytes,
			durationMs: backupDurationMs,
		});
	} else if (backupError) {
		ctx.broadcast({
			type: "backup_event",
			event: "backup_failed",
			sessionId: result.sessionId,
			error: backupError,
			durationMs: backupDurationMs,
		});
	}
	peer.selectedSessionId = result.sessionId;
	const trackedMode =
		approvalMode ??
		(config?.autoApproveTools === false ? "manual" : undefined);
	ctx.sessions.set(result.sessionId, {
		sessionId: result.sessionId,
		status: "running",
		title: prompt.length > 34 ? `${prompt.slice(0, 31)}...` : prompt,
		workspaceRoot: context.workspaceRoot,
		cwd: context.cwd,
		provider: context.providerId,
		model: context.modelId,
		source: SessionSource.WEB,
		createdAt: Date.now(),
		updatedAt: Date.now(),
		prompt,
		agentCount: 1,
		participantCount: 1,
		...(trackedMode ? { approvalMode: trackedMode } : {}),
	});
	const tracked = ctx.sessions.get(result.sessionId);
	ctx.send(peer, { type: "session_started", sessionId: result.sessionId });
	ctx.send(peer, {
		type: "session_hydrated",
		sessionId: result.sessionId,
		status: tracked?.status,
		providerId: context.providerId,
		modelId: context.modelId,
		messages: [],
	});
	broadcastHubState(ctx);
	await ctx.cline.send({
		sessionId: result.sessionId,
		prompt,
		mode,
		userImages: attachments?.userImages,
	});
}

export async function sendMessage(
	ctx: HubContext,
	peer: BrowserPeer,
	text: string,
	config?: WebviewConfig,
	attachments?: { userImages?: string[] },
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	if (!peer.selectedSessionId) {
		await createSession(ctx, peer, text, config, attachments);
		return;
	}
	await ctx.cline.send({
		sessionId: peer.selectedSessionId,
		prompt: text,
		mode: config?.mode === "plan" ? "plan" : "act",
		userImages: attachments?.userImages,
	});
}

/**
 * MVD: switch the plan/act (Cline conversation) mode of an existing session.
 *
 * The plan-mode command guard is registered when the session runtime is built,
 * so a turn-level `mode` on `send` only changes the prompt. Switching reliably
 * means rebuilding the runtime for the same session id with the new mode and
 * the existing history as `initialMessages` (mirrors VSCode's
 * `sdk-mode-coordinator.ts`). A running turn is aborted first.
 */
export async function setSessionMode(
	ctx: HubContext,
	peer: BrowserPeer,
	sessionId: string,
	requestedMode: unknown,
	syncHubClientsAndSessions: () => Promise<void>,
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	const nextMode = parseSessionMode(requestedMode);
	if (!nextMode) throw new Error(`Invalid session mode: ${String(requestedMode)}`);
	const targetSessionId = sessionId.trim();
	if (!targetSessionId) throw new Error("sessionId is required");
	const session = await ctx.cline.get(targetSessionId);
	if (!session) throw new Error(`Session ${targetSessionId} was not found.`);
	const metadata =
		session.metadata && typeof session.metadata === "object"
			? (session.metadata as Record<string, unknown>)
			: {};
	const previousMode = sessionModeFromMetadata(metadata);
	if (previousMode === nextMode) {
		const tracked = ctx.sessions.get(targetSessionId);
		if (tracked) tracked.mode = nextMode;
		ctx.send(peer, {
			type: "session_mode_changed",
			sessionId: targetSessionId,
			mode: nextMode,
		});
		return;
	}
	if (session.status === "running") {
		rejectPendingApprovalsForSession(
			ctx,
			targetSessionId,
			"Session mode changed before approval was resolved.",
		);
		await ctx.cline.abort(targetSessionId);
		if (!(await waitForSessionTurnEnd(ctx, targetSessionId))) {
			throw new Error("当前会话本轮仍在运行，请先中止后再切换模式");
		}
	}
	const messages = ctx.cline.readLiveMessages
		? await ctx.cline.readLiveMessages(targetSessionId)
		: await ctx.cline.readMessages(targetSessionId);
	const result = await ctx.cline.start(
		buildStartInputFromSession(session, {
			sessionId: targetSessionId,
			mode: nextMode,
			initialMessages: messages as MessageWithMetadata[],
			sessionMetadata: { ...metadata, mode: nextMode },
		}),
	);
	if (result.sessionId !== targetSessionId) {
		throw new Error(
			`模式切换未能复用会话 ${targetSessionId}（返回 ${result.sessionId}）`,
		);
	}
	const tracked = ctx.sessions.get(targetSessionId);
	if (tracked) {
		tracked.mode = nextMode;
		tracked.updatedAt = Date.now();
	}
	ctx.pushEvent(
		"Session mode switched",
		`${targetSessionId}: ${previousMode} → ${nextMode}`,
		"info",
	);
	await syncHubClientsAndSessions();
	ctx.send(peer, {
		type: "session_mode_changed",
		sessionId: targetSessionId,
		mode: nextMode,
	});
	const hydrated = {
		type: "session_hydrated" as const,
		sessionId: targetSessionId,
		status: "idle",
		providerId: session.provider,
		modelId: session.model,
		mode: nextMode,
		approvalMode: parseApprovalMode(metadata.approvalMode) ?? undefined,
		messages: mapHistoryToWebviewMessages(messages),
	};
	for (const selectedPeer of ctx.peers) {
		if (selectedPeer !== peer && selectedPeer.selectedSessionId === targetSessionId) {
			ctx.send(selectedPeer, hydrated);
		}
	}
	broadcastHubState(ctx);
}

export async function deleteSession(
	ctx: HubContext,
	peer: BrowserPeer,
	sessionId: string,
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	const deleted = await ctx.cline.delete(sessionId);
	if (!deleted) {
		ctx.send(peer, {
			type: "status",
			text: `Session ${sessionId} was not found.`,
		});
		return;
	}
	ctx.sessions.delete(sessionId);
	if (peer.selectedSessionId === sessionId) {
		peer.selectedSessionId = undefined;
		ctx.send(peer, { type: "reset_done" });
	}
	ctx.send(peer, { type: "status", text: `Deleted session ${sessionId}` });
	broadcastHubState(ctx);
}

export async function resetPeer(
	ctx: HubContext,
	peer: BrowserPeer,
): Promise<void> {
	if (peer.selectedSessionId) {
		rejectPendingApprovalsForSession(
			ctx,
			peer.selectedSessionId,
			"Session detached before approval was resolved.",
		);
	}
	peer.selectedSessionId = undefined;
	ctx.send(peer, { type: "reset_done" });
	ctx.send(peer, webviewSessionsPayload(ctx));
}

export async function abortPeerTurn(
	ctx: HubContext,
	peer: BrowserPeer,
): Promise<void> {
	if (!ctx.cline || !peer.selectedSessionId) return;
	rejectPendingApprovalsForSession(
		ctx,
		peer.selectedSessionId,
		"Turn aborted before approval was resolved.",
	);
	await ctx.cline.abort(peer.selectedSessionId);
	ctx.send(peer, { type: "status", text: "Abort requested." });
}

export async function forkPeerSession(
	ctx: HubContext,
	peer: BrowserPeer,
	syncHubClientsAndSessions: () => Promise<void>,
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	const forkedFromSessionId = peer.selectedSessionId;
	if (!forkedFromSessionId) {
		ctx.send(peer, { type: "fork_error", text: "No active session to fork." });
		return;
	}
	try {
		const rawMessages = (await ctx.cline.readMessages(
			forkedFromSessionId,
		)) as MessageWithMetadata[];
		if (rawMessages.length === 0) {
			ctx.send(peer, {
				type: "fork_error",
				text: "Cannot fork an empty session.",
			});
			return;
		}
		const sourceSession = await ctx.cline.get(forkedFromSessionId);
		if (!sourceSession) {
			ctx.send(peer, {
				type: "fork_error",
				text: `Session ${forkedFromSessionId} was not found.`,
			});
			return;
		}
		const checkpointMetadata = sourceSession.metadata?.checkpoint;
		const result = await ctx.cline.start(
			buildStartInputFromSession(sourceSession, {
				initialMessages: rawMessages,
				sessionMetadata: {
					...(sourceSession.metadata ?? {}),
					fork: {
						forkedFromSessionId,
						forkedAt: new Date().toISOString(),
						source: sourceSession.source,
						...(checkpointMetadata !== undefined
							? { checkpoints: checkpointMetadata }
							: {}),
					},
				},
			}),
		);
		peer.selectedSessionId = result.sessionId;
		const newSession = await ctx.cline.get(result.sessionId);
		const tracked = newSession ? trackSession(newSession) : undefined;
		if (tracked) ctx.sessions.set(tracked.sessionId, tracked);
		ctx.send(peer, { type: "session_started", sessionId: result.sessionId });
		ctx.send(peer, {
			type: "session_hydrated",
			sessionId: result.sessionId,
			status: newSession?.status,
			providerId: newSession?.provider,
			modelId: newSession?.model,
			messages: mapHistoryToWebviewMessages(rawMessages),
		});
		ctx.send(peer, {
			type: "fork_done",
			forkedFromSessionId,
			newSessionId: result.sessionId,
		});
		await syncHubClientsAndSessions();
		broadcastHubState(ctx);
	} catch (error) {
		ctx.send(peer, {
			type: "fork_error",
			text: error instanceof Error ? error.message : String(error),
		});
	}
}

export async function restorePeerSession(
	ctx: HubContext,
	peer: BrowserPeer,
	checkpointRunCount: number,
	syncHubClientsAndSessions: () => Promise<void>,
): Promise<void> {
	if (!ctx.cline) throw new Error("Hub is not connected.");
	const sourceSessionId = peer.selectedSessionId;
	if (!sourceSessionId) {
		ctx.send(peer, { type: "error", text: "No active session to restore." });
		return;
	}
	const sourceSession = await ctx.cline.get(sourceSessionId);
	if (!sourceSession) {
		ctx.send(peer, {
			type: "error",
			text: `Session ${sourceSessionId} was not found.`,
		});
		return;
	}
	const result = await ctx.cline.restore({
		sessionId: sourceSessionId,
		checkpointRunCount,
		cwd: sourceSession.cwd,
		start: buildStartInputFromSession(sourceSession, {
			sessionMetadata: {
				...(sourceSession.metadata ?? {}),
				restoredFromSessionId: sourceSessionId,
				restoredCheckpointRunCount: checkpointRunCount,
			},
		}),
		restore: { messages: true, workspace: true },
	});
	if (!result.sessionId) {
		ctx.send(peer, {
			type: "error",
			text: "Checkpoint restore did not start a session.",
		});
		return;
	}
	peer.selectedSessionId = result.sessionId;
	const restoredSession = await ctx.cline.get(result.sessionId);
	const tracked = restoredSession ? trackSession(restoredSession) : undefined;
	if (tracked) ctx.sessions.set(tracked.sessionId, tracked);
	const messages =
		result.messages ?? (await loadHistoryFor(ctx, result.sessionId));
	ctx.send(peer, { type: "session_started", sessionId: result.sessionId });
	ctx.send(peer, {
		type: "session_hydrated",
		sessionId: result.sessionId,
		status: restoredSession?.status,
		providerId: restoredSession?.provider,
		modelId: restoredSession?.model,
		messages: mapHistoryToWebviewMessages(messages),
	});
	await syncHubClientsAndSessions();
	broadcastHubState(ctx);
}

export async function initializePeer(
	ctx: HubContext,
	peer: BrowserPeer,
	syncHubClientsAndSessions: () => Promise<void>,
): Promise<void> {
	await syncHubClientsAndSessions();
	ctx.send(peer, { type: "status", text: "Cline Hub is ready." });
	ctx.send(peer, { type: "defaults", defaults: resolveBrowserDefaults(ctx) });
	await loadProviders(ctx, peer);
	await sendProviderCatalog(ctx, peer);
	ctx.send(peer, webviewSessionsPayload(ctx));
	ctx.send(peer, hubStatePayload(ctx));
}
