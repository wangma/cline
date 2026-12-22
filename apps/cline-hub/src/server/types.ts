import type { SaveProviderSettingsActionRequest } from "@cline/core";
import type { ToolApprovalResult } from "@cline/shared";
import type {
	WebviewApprovalMode,
	WebviewInboundMessage,
	WebviewReasonLevel,
} from "../webview-protocol";
import type { ActivityLogSessionInfo } from "./activity-log";
import type { ApprovalMode } from "./approval-policy";
import type { GatewayMode, GatewayVerdict } from "./gateway/types";

export type BrowserFrame = WebviewInboundMessage | { type: "restart_hub" };

export type ProviderSettingsUpdate = Partial<
	Omit<SaveProviderSettingsActionRequest, "action" | "providerId">
>;

export interface BrowserConfig {
	inviteRequired: boolean;
	publicUrl: string;
}

export type TrackedClient = {
	clientId: string;
	displayName?: string;
	clientType: string;
	connectedAt: number;
	version?: string;
	pid?: number;
};

export type TrackedSession = {
	sessionId: string;
	status: string;
	title: string;
	workspaceRoot: string;
	cwd?: string;
	provider?: string;
	model?: string;
	mode?: "act" | "plan";
	source?: string;
	createdAt: number;
	updatedAt: number;
	createdByClientId?: string;
	prompt?: string;
	inputTokens?: number;
	outputTokens?: number;
	totalCost?: number;
	agentCount: number;
	participantCount: number;
	approvalMode?: WebviewApprovalMode;
};

export type SessionContext = {
	workspaceRoot: string;
	cwd: string;
	providerId: string;
	modelId: string;
};

export type BrowserPeer = {
	socket: Bun.ServerWebSocket<BrowserPeer>;
	displayName: string;
	selectedSessionId?: string;
	unsubscribeEvents?: () => void;
	sending: boolean;
};

export type PendingGatewayApproval = {
	verdict: GatewayVerdict;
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
	segments?: Array<{
		raw: string;
		executable: string;
		level: GatewayVerdict["level"];
		categories: string[];
	}>;
};

export type PendingApprovalActivity = {
	session: ActivityLogSessionInfo;
	toolName: string;
	toolCallId?: string;
	approvalMode: ApprovalMode;
	gatewayEnabled: boolean;
	gatewayMode?: GatewayMode;
	experimentGroup?: string;
	configVersion?: number;
	legacyDecision?: string;
	legacyReason?: string;
	shadow?: boolean;
	commands: string[];
	input?: unknown;
	verdict?: GatewayVerdict;
};

export type PendingToolApproval = {
	sessionId: string;
	resolve: (result: ToolApprovalResult) => void;
	timeout: ReturnType<typeof setTimeout>;
	createdAt: number;
	gateway?: PendingGatewayApproval;
	activity?: PendingApprovalActivity;
};

export type JsonRecord = Record<string, unknown>;

export type { WebviewReasonLevel };
