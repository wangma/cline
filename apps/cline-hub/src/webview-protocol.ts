import type {
	ChatMessage as CoreChatMessage,
	ProviderListItem,
	ProviderModel,
} from "@cline/core";
import type { GeneratedMedia } from "@cline/shared";

export type WebviewUsage = {
	inputTokens?: number;
	outputTokens?: number;
	cacheCreationInputTokens?: number;
	cacheReadInputTokens?: number;
	totalCost?: number;
};

export type WebviewProviderModel = Pick<
	ProviderModel,
	| "id"
	| "name"
	| "operation"
	| "supportsReasoning"
	| "inputModalities"
	| "outputModalities"
> & {
	supportsThinking?: boolean;
};

export type WebviewProviderCatalogItem = ProviderListItem;

export type WebviewReasonLevel = "none" | "low" | "medium" | "high";

export type WebviewToolEvent = {
	toolCallId?: string;
	toolName?: string;
	status: "running" | "completed" | "failed";
	input?: unknown;
	output?: unknown;
	error?: string;
};

export type WebviewChatMessageBlock =
	| { id: string; type: "text"; text: string }
	| { id: string; type: "reasoning"; text: string; redacted?: boolean }
	| { id: string; type: "media"; media: GeneratedMedia }
	| {
			id: string;
			type: "tool";
			toolEvent: NonNullable<WebviewChatMessage["toolEvents"]>[number];
	  };

export type WebviewChatMessage = Omit<
	CoreChatMessage,
	"content" | "createdAt" | "meta" | "role" | "sessionId"
> & {
	role:
		| Extract<CoreChatMessage["role"], "user" | "assistant" | "error">
		| "meta";
	text: string;
	reasoning?: string;
	reasoningRedacted?: boolean;
	checkpoint?: NonNullable<CoreChatMessage["meta"]>["checkpoint"];
	toolEvents?: Array<{
		id: string;
		toolCallId?: string;
		name: string;
		text: string;
		state: "input-available" | "output-available" | "output-error";
		input?: unknown;
		output?: unknown;
		error?: string;
	}>;
	blocks?: WebviewChatMessageBlock[];
};

export type WebviewApprovalMode =
	| "manual"
	| "non-command"
	| "safe-commands"
	| "all-except-risky";

export type WebviewGatewayMode = "off" | "shadow" | "active";

export type WebviewConfig = {
	provider?: string;
	model?: string;
	mode?: "act" | "plan";
	systemPrompt?: string;
	maxIterations?: number;
	reasonLevel?: WebviewReasonLevel;
	enableTools?: boolean;
	enableSpawn?: boolean;
	enableTeams?: boolean;
	autoApproveTools?: boolean;
	approvalMode?: WebviewApprovalMode;
};

export type WebviewChatAttachments = {
	userImages?: string[];
};

export type WebviewGatewaySummary = {
	level: "L0" | "L1" | "L2" | "L3" | "L4";
	decision:
		| "allow"
		| "allow_with_constraints"
		| "deny"
		| "ask_ai"
		| "ask_human";
	origin: "mode" | "rule" | "ticket" | "judge" | "default";
	reasons: string[];
	constraints: Array<{ kind: string; detail: string }>;
	rollback?: string;
	categories?: string[];
	ruleId?: string;
	gray?: { reason: string };
	judge?: {
		stage: "off" | "shadow" | "assist" | "auto";
		decision?: "allow" | "ask_human" | "deny";
		confidence?: number;
		reason?: string;
		error?: string;
	};
};

export type WebviewGatewayStatus = {
	enabled: boolean;
	mode: WebviewGatewayMode;
	modeSource: "state" | "lock" | "env" | "config" | "default";
	locked: boolean;
	experimentGroup: string;
	configVersion: number;
	statePath?: string;
	persistError?: string;
	configPath?: string;
	configLoaded: boolean;
	configError?: string;
	configWarnings: string[];
	judgeStage: "off" | "shadow" | "assist" | "auto";
	auditPath: string;
	tickets: { active: number; total: number };
	commandsInSession: Record<string, number>;
	environment?: {
		timestamp: string;
		ok: boolean;
		targetPath: string;
		diskFreePercent?: number;
		memoryFreePercent?: number;
		reasons: string[];
		error?: string;
	};
	lastAcceptance?: {
		ok: boolean;
		ranAt: string;
		reason?: string;
		checks: Array<{
			id: string;
			label: string;
			command: string;
			ok: boolean;
			exitCode?: number;
			durationMs: number;
			output?: string;
			error?: string;
			skipped?: boolean;
		}>;
	};
};

export type WebviewToolApprovalRequest = {
	approvalId: string;
	sessionId: string;
	agentId: string;
	conversationId: string;
	iteration: number;
	toolCallId: string;
	toolName: string;
	input: unknown;
	policy?: Record<string, unknown>;
	/** Risk-ladder verdict when the approval gateway is enabled. */
	gateway?: WebviewGatewaySummary;
};

export type WebviewDefaults = {
	provider?: string;
	model?: string;
	workspaceRoot: string;
	cwd: string;
};

export type WebviewSessionSummary = {
	sessionId: string;
	title?: string;
	status?: string;
	source?: string;
	providerId?: string;
	model?: string;
	mode?: "act" | "plan";
	workspaceRoot?: string;
	createdAt?: number;
	updatedAt?: number;
	inputTokens?: number;
	outputTokens?: number;
	totalCost?: number;
};

export type WebviewConnectedClient = {
	clientId: string;
	displayName?: string;
	clientType: string;
	version?: string;
	pid?: number;
	connectedAt: number;
};

export type WebviewClientSummary = {
	label: string;
	name: string;
	sessionCount: number;
};

export type WebviewConnectorField = {
	flag: string;
	label: string;
	placeholder?: string;
	required?: boolean;
	help?: string[];
	initialValue?: string;
	options?: Array<{ value: string; label: string; hint?: string }>;
	includeWhen?: {
		flag: string;
		equals?: string;
		notEquals?: string;
	};
};

export type WebviewConnectorSecurityField = {
	key: string;
	label: string;
	placeholder?: string;
	help?: string[];
	requiredMessage: string;
};

export type WebviewConnectorChannel = {
	id: string;
	name: string;
	type: "polling" | "webhook" | "hybrid";
	hint: string;
	fields: WebviewConnectorField[];
	security?: {
		prompt: string;
		fields: WebviewConnectorSecurityField[];
	};
};

export type WebviewActiveConnector = {
	id: string;
	type: string;
	pid: number;
	hubUrl: string;
	startedAt?: string;
	applicationId?: string;
	botUsername?: string;
	userName?: string;
	phoneNumberId?: string;
	port?: number;
	baseUrl?: string;
	connectionMode?: string;
};

export type WebviewConnectorChannelsResponse = {
	available: WebviewConnectorChannel[];
	active: WebviewActiveConnector[];
};

export type WebviewActionSessionSummary = {
	sessionId: string;
	title: string;
	status: string;
	workspaceRoot: string;
	workspaceName: string;
	cwd?: string;
	model?: string;
	mode?: "act" | "plan";
	provider?: string;
	createdAt: number;
	updatedAt: number;
	createdByClientId?: string;
	prompt?: string;
	inputTokens?: number;
	outputTokens?: number;
	totalCost?: number;
	agentCount: number;
};

export type WebviewHubEvent = {
	id: string;
	title: string;
	body: string;
	severity: "info" | "success" | "warn" | "error";
	timestamp: number;
};

export type WebviewHubState = {
	type: "hub_state";
	connected: boolean;
	hubUrl?: string;
	hubStartedAt?: string;
	coreVersion?: string;
	hubUptime?: string;
	clients: WebviewConnectedClient[];
	connectors: WebviewActiveConnector[];
	sessions: WebviewActionSessionSummary[];
	clientSummaries: WebviewClientSummary[];
	sessionSummaries: WebviewActionSessionSummary[];
	events: WebviewHubEvent[];
	lastWorkspaceRoot?: string;
	host?: { platform: string; arch: string; hostname: string };
	versions?: { hub: string; bridge: string; core: string };
	service?: { autostart: boolean | null; manager: string };
};

export type WebviewFsListEntry = {
	name: string;
	isDir: boolean;
	path: string;
};

export type WebviewFsListResult = {
	path: string;
	parent: string | null;
	roots: string[];
	entries: WebviewFsListEntry[];
	truncated: boolean;
};

export type WebviewFsReadResult = {
	path: string;
	name: string;
	size: number;
	modifiedAt: string;
	content: string;
};

export type WebviewFsWriteResult = {
	path: string;
	name: string;
	size: number;
	created: boolean;
	modifiedAt: string;
};

export type WebviewBackupSnapshot = {
	sessionId: string | null;
	workspaceRoot: string;
	archivePath: string;
	sha256: string;
	bytes: number;
	createdAt: string;
};

export type WebviewInboundMessage =
	| { type: "ready" }
	| { type: "restart_hub" }
	| { type: "fs.list"; requestId: string; path?: string }
	| { type: "fs.read"; requestId: string; path: string }
	| {
			type: "fs.write";
			requestId: string;
			path: string;
			content: string;
			overwrite?: boolean;
	  }
	| { type: "backups.list"; requestId: string }
	| {
			type: "backups.cleanup";
			requestId: string;
			sessionId?: string;
			all?: boolean;
	  }
	| {
			type: "desktopCommand";
			id: string;
			command: string;
			args?: Record<string, unknown>;
	  }
	| {
			type: "send";
			prompt: string;
			config?: WebviewConfig;
			attachments?: WebviewChatAttachments;
	  }
	| { type: "abort" }
	| { type: "reset" }
	| {
			type: "approval_response";
			approvalId: string;
			approved: boolean;
			reason?: string;
			/** Approve this exact command for the rest of the session (L2 only). */
			remember?: boolean;
	  }
	| { type: "gateway_status"; requestId: string }
	| {
			type: "gateway_set_mode";
			requestId: string;
			mode: WebviewGatewayMode;
			/** Omit to preserve, null/"" to clear the custom group. */
			experimentGroup?: string | null;
	  }
	| { type: "gateway_reload"; requestId: string }
	| { type: "loadModels"; providerId: string }
	| { type: "loadProviderCatalog" }
	| {
			type: "saveProviderSettings";
			providerId: string;
			enabled?: boolean;
			apiKey?: string;
			baseUrl?: string;
	  }
	| { type: "runProviderOAuthLogin"; providerId: string }
	| { type: "attachSession"; sessionId: string }
	| { type: "deleteSession"; sessionId: string }
	| {
			type: "updateSessionMetadata";
			sessionId: string;
			metadata: Record<string, unknown>;
	  }
	| {
			/**
			 * Rebuilds the session runtime in the requested plan/act mode while
			 * keeping the same session id and message history (MVD: in-chat mode
			 * switch). A running turn is aborted first.
			 */
			type: "setSessionMode";
			sessionId: string;
			mode: "act" | "plan";
	  }
	| { type: "restore"; checkpointRunCount: number }
	| { type: "forkSession" };

export type WebviewOutboundMessage =
	| { type: "status"; text: string }
	/**
	 * `recoverable: true` marks an in-run notice (e.g. a MistakeTracker
	 * mistake such as a plan-mode guard-blocked command) — the run continues,
	 * so peers should not treat it as the turn's outcome. Absent/false means
	 * a genuine failure.
	 */
	| { type: "error"; text: string; recoverable?: boolean }
	| {
			type: "desktopCommandResult";
			id: string;
			ok: true;
			result: unknown;
	  }
	| {
			type: "desktopCommandResult";
			id: string;
			ok: false;
			error: string;
	  }
	| { type: "session_started"; sessionId: string }
	| {
			type: "session_mode_changed";
			sessionId: string;
			mode: "act" | "plan";
	  }
	| {
			type: "session_hydrated";
			sessionId: string;
			status?: string;
			providerId?: string;
			modelId?: string;
			mode?: "act" | "plan";
			approvalMode?: WebviewApprovalMode;
			messages: WebviewChatMessage[];
	  }
	| { type: "assistant_delta"; text: string }
	| { type: "reasoning_delta"; text: string; redacted?: boolean }
	| { type: "assistant_media"; media: GeneratedMedia }
	| { type: "tool_event"; text: string; event?: WebviewToolEvent }
	| ({ type: "approval_request" } & WebviewToolApprovalRequest)
	| {
			type: "approval_resolved";
			approvalId: string;
			approved: boolean;
			reason?: string;
	  }
	| {
			type: "gateway_status";
			requestId?: string;
			status: WebviewGatewayStatus;
	  }
	| {
			type: "gateway_mode_result";
			requestId: string;
			ok: boolean;
			status?: WebviewGatewayStatus;
			error?: string;
			code?: string;
	  }
	| {
			type: "turn_done";
			finishReason: string;
			iterations: number;
			usage?: WebviewUsage;
	  }
	| {
			type: "providers";
			providers: Array<
				Pick<ProviderListItem, "defaultModelId" | "enabled" | "id" | "name">
			>;
	  }
	| {
			type: "provider_catalog";
			providers: WebviewProviderCatalogItem[];
			settingsPath: string;
	  }
	| {
			type: "provider_settings_saved";
			providerId: string;
			enabled: boolean;
	  }
	| {
			type: "provider_oauth_login_done";
			providerId: string;
			accessTokenPresent: boolean;
	  }
	| { type: "models"; providerId: string; models: WebviewProviderModel[] }
	| { type: "sessions"; sessions: WebviewSessionSummary[] }
	| WebviewHubState
	| { type: "defaults"; defaults: WebviewDefaults }
	| { type: "reset_done" }
	| {
			type: "fork_done";
			forkedFromSessionId: string;
			newSessionId: string;
	  }
	| { type: "fork_error"; text: string }
	| {
			type: "fs.list.result";
			requestId: string;
			ok: true;
			result: WebviewFsListResult;
	  }
	| {
			type: "fs.list.result";
			requestId: string;
			ok: false;
			error: string;
			code?: string;
	  }
	| {
			type: "fs.read.result";
			requestId: string;
			ok: true;
			result: WebviewFsReadResult;
	  }
	| {
			type: "fs.read.result";
			requestId: string;
			ok: false;
			error: string;
			code?: string;
	  }
	| {
			type: "fs.write.result";
			requestId: string;
			ok: true;
			result: WebviewFsWriteResult;
	  }
	| {
			type: "fs.write.result";
			requestId: string;
			ok: false;
			error: string;
			code?: string;
	  }
	| {
			type: "backups.list.result";
			requestId: string;
			ok: true;
			result: { backupDir: string; snapshots: WebviewBackupSnapshot[] };
	  }
	| {
			type: "backups.list.result";
			requestId: string;
			ok: false;
			error: string;
			code?: string;
	  }
	| {
			type: "backups.cleanup.result";
			requestId: string;
			ok: true;
			result: {
				removed: Array<{
					archivePath: string;
					sessionId: string | null;
					reason: string;
				}>;
				keptBytes: number;
			};
	  }
	| {
			type: "backups.cleanup.result";
			requestId: string;
			ok: false;
			error: string;
			code?: string;
	  }
	| {
			type: "backup_event";
			event: "backup_created" | "backup_failed";
			sessionId?: string | null;
			archivePath?: string;
			sha256Prefix?: string;
			bytes?: number;
			durationMs?: number;
			error?: string;
	  };
