import type { ApprovalMode } from "../approval-policy";

/** Risk ladder from the command gateway spec (docs/CLINE_MOBILE_AI_APPROVAL.md §7.3). */
export type RiskLevel = "L0" | "L1" | "L2" | "L3" | "L4";

export const RISK_LEVEL_ORDER: readonly RiskLevel[] = [
	"L0",
	"L1",
	"L2",
	"L3",
	"L4",
] as const;

export type GatewayAction =
	| "allow"
	| "allow_with_constraints"
	| "deny"
	| "ask_ai"
	| "ask_human";

export const GATEWAY_MODES = ["off", "shadow", "active"] as const;

/** Device-level runtime mode. See docs/CLINE_MOBILE_AI_APPROVAL.md §14. */
export type GatewayMode = (typeof GATEWAY_MODES)[number];

export type GatewayModeSource = "state" | "lock" | "env" | "config" | "default";

export function parseGatewayMode(value: unknown): GatewayMode | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	return (GATEWAY_MODES as readonly string[]).includes(normalized)
		? (normalized as GatewayMode)
		: undefined;
}

export function defaultExperimentGroup(mode: GatewayMode): string {
	if (mode === "off") return "control";
	if (mode === "shadow") return "shadow";
	return "treatment";
}

export function normalizeExperimentGroup(
	value: unknown,
): { ok: true; value: string | undefined } | { ok: false } {
	if (value === undefined || value === null)
		return { ok: true, value: undefined };
	if (typeof value !== "string") return { ok: false };
	const trimmed = value.trim();
	if (!trimmed) return { ok: true, value: undefined };
	if (trimmed.length > 64 || /[\r\n\t]/.test(trimmed)) return { ok: false };
	return { ok: true, value: trimmed };
}

export type GatewayConstraintKind =
	| "workspace_only"
	| "network_allowlist"
	| "timeout"
	| "no_sudo"
	| "no_secrets"
	| "snapshot_recommended";

export interface GatewayConstraint {
	kind: GatewayConstraintKind;
	detail: string;
}

export interface GatewayContext {
	platform: string;
	sessionId: string;
	workspaceRoot: string;
	cwd: string;
	homeDir: string;
	gitBranch?: string;
	/** Hosts the operator allows the gateway to reach without escalation. */
	allowedHosts?: string[];
}

export interface Redirection {
	op: string;
	target?: string;
	writes: boolean;
}

export interface CommandSegment {
	raw: string;
	executable: string;
	args: string[];
	wrappers: string[];
	envAssignments: string[];
	elevated: boolean;
	hasGlob: boolean;
	redirections: Redirection[];
	/** Segment uses syntax we cannot fully reason about (xargs, eval, ...). */
	complex: boolean;
}

export interface ShellAnalysis {
	raw: string;
	segments: CommandSegment[];
	hasPipe: boolean;
	hasChain: boolean;
	hasSubshell: boolean;
	hasCommandSubstitution: boolean;
	hasHereDoc: boolean;
	hasGlob: boolean;
	writesFiles: boolean;
	parseErrors: string[];
	complex: boolean;
}

export interface CommandClassification {
	level: RiskLevel;
	categories: string[];
	reasons: string[];
	/** Classifier is unsure; AI judge / human should decide. */
	gray: boolean;
	/** Always requires a human tap even if a ticket exists. */
	requiresHuman: boolean;
	forbidden: boolean;
	constraints: GatewayConstraint[];
	rollback: string;
	networkHosts: string[];
	outsideWorkspace: boolean;
	elevated: boolean;
}

export interface GatewayAllowRule {
	id?: string;
	pattern: string;
	reason?: string;
	level?: RiskLevel;
}

export interface GatewayJudgeConfig {
	stage?: "off" | "shadow" | "assist" | "auto";
	baseUrl?: string;
	model?: string;
	apiKeyEnv?: string;
	confidenceThreshold?: number;
	timeoutMs?: number;
}

export interface GatewayLimitsConfig {
	diskMinFreePercent?: number;
	memoryMinFreePercent?: number;
	maxCommandsPerSession?: number;
	acceptanceEveryCommands?: number;
	acceptanceEveryMinutes?: number;
	acceptFailureThreshold?: number;
	ticketTtlMinutes?: number;
	ticketMaxUses?: number;
}

export interface GatewayConfigFile {
	version?: number;
	/** Canonical mode; takes precedence over legacy `enabled`. */
	mode?: GatewayMode;
	enabled?: boolean;
	denyPatterns?: string[];
	askHumanPatterns?: string[];
	allowRules?: GatewayAllowRule[];
	allowedHosts?: string[];
	limits?: GatewayLimitsConfig;
	judge?: GatewayJudgeConfig;
	acceptanceChecks?: AcceptanceCheck[];
}

export interface ResolvedGatewayConfig {
	version: number;
	mode: GatewayMode;
	/** Derived compatibility flag: true whenever mode is shadow or active. */
	enabled: boolean;
	denyPatterns: RegExp[];
	askHumanPatterns: RegExp[];
	allowRules: Array<{
		id: string;
		pattern: RegExp;
		reason: string;
		level: RiskLevel;
	}>;
	allowedHosts: string[];
	limits: Required<GatewayLimitsConfig>;
	judge: {
		stage: "off" | "shadow" | "assist" | "auto";
		baseUrl: string;
		model: string;
		apiKeyEnv: string;
		confidenceThreshold: number;
		timeoutMs: number;
	};
	acceptanceChecks: AcceptanceCheck[];
	source: {
		path?: string;
		loaded: boolean;
		error?: string;
		warnings: string[];
		modeSource?: Exclude<GatewayModeSource, "state" | "lock">;
	};
}

export interface GatewayPersistedState {
	version: 1;
	mode: GatewayMode;
	experimentGroup?: string;
	updatedAt?: string;
	updatedBy?: string;
}

export interface GatewayStateLoadResult {
	path: string;
	loaded: boolean;
	state?: GatewayPersistedState;
	error?: string;
	warnings: string[];
}

export interface GrayAnalysis {
	reason: string;
	classifications?: CommandClassification[];
}

export interface JudgeOutcome {
	stage: "off" | "shadow" | "assist" | "auto";
	called: boolean;
	decision?: "allow" | "ask_human" | "deny";
	confidence?: number;
	riskLevel?: RiskLevel;
	reason?: string;
	constraints?: string[];
	rollback?: string;
	durationMs?: number;
	model?: string;
	error?: string;
}

export interface GatewayVerdict {
	decision: GatewayAction;
	level: RiskLevel;
	reasons: string[];
	constraints: GatewayConstraint[];
	rollback: string;
	categories: string[];
	ruleId?: string;
	origin: "mode" | "rule" | "ticket" | "judge" | "default";
	ticketId?: string;
	gray?: GrayAnalysis;
	judge?: JudgeOutcome;
}

export interface GatewayTicket {
	id: string;
	sessionId: string;
	pattern: string;
	normalizedCommand: string;
	level: RiskLevel;
	reason: string;
	createdAt: number;
	expiresAt: number;
	uses: number;
	maxUses: number;
}

/**
 * Result of the host environment probe (disk / memory headroom). The gateway
 * guard uses it to avoid auto-approving commands when the host is already in a
 * degraded state.
 */
export interface EnvironmentProbeResult {
	timestamp: string;
	ok: boolean;
	targetPath: string;
	diskFreePercent?: number;
	memoryFreePercent?: number;
	reasons: string[];
	error?: string;
}

export interface AcceptanceCheck {
	id: string;
	label: string;
	command: string;
	timeoutMs?: number;
	required?: boolean;
}

export interface AcceptanceCheckResult {
	id: string;
	label: string;
	command: string;
	ok: boolean;
	exitCode?: number;
	durationMs: number;
	output?: string;
	error?: string;
	skipped?: boolean;
}

export interface AcceptanceResult {
	ok: boolean;
	ranAt: string;
	checks: AcceptanceCheckResult[];
	reason?: string;
}

export interface GatewayStatusPayload {
	enabled: boolean;
	mode: GatewayMode;
	modeSource: GatewayModeSource;
	locked: boolean;
	experimentGroup: string;
	configVersion: number;
	statePath?: string;
	persistError?: string;
	configPath?: string;
	configLoaded: boolean;
	configError?: string;
	configWarnings: string[];
	judgeStage: ResolvedGatewayConfig["judge"]["stage"];
	auditPath: string;
	tickets: { active: number; total: number };
	commandsInSession: Record<string, number>;
	environment?: EnvironmentProbeResult;
	lastAcceptance?: AcceptanceResult;
}

export interface GatewayAuditRecord {
	id: string;
	timestamp: string;
	mode?: GatewayMode;
	experimentGroup?: string;
	configVersion?: number;
	legacyDecision?: string;
	legacyReason?: string;
	shadow?: boolean;
	sessionId: string;
	platform: string;
	toolName: string;
	workspaceRoot: string;
	cwd: string;
	approvalMode: ApprovalMode;
	level: RiskLevel;
	decision: GatewayAction;
	finalDecision: GatewayAction;
	resolution:
		| "auto_allow"
		| "auto_deny"
		| "blocked"
		| "human_approved"
		| "human_denied"
		| "timeout"
		| "offline"
		| "cancelled";
	resolvedBy: "gateway" | "hub" | "peer" | "judge" | "system";
	waitMs?: number;
	reasons: string[];
	constraints: GatewayConstraint[];
	rollback: string;
	categories: string[];
	ruleId?: string;
	origin: GatewayVerdict["origin"];
	gray?: boolean;
	judge?: JudgeOutcome;
	ticketId?: string;
	commands: string[];
	segments?: Array<{
		raw: string;
		executable: string;
		level: RiskLevel;
		categories: string[];
	}>;
}

/** Control-plane audit entry appended alongside approval audit records. */
export interface GatewayModeAuditRecord {
	type: "gateway_mode_changed";
	id: string;
	timestamp: string;
	previousMode: GatewayMode;
	mode: GatewayMode;
	experimentGroup: string;
	configVersion: number;
	updatedBy: string;
	locked?: boolean;
	persistError?: string;
}

export type GatewayAuditEntry = GatewayAuditRecord | GatewayModeAuditRecord;

export interface GatewayModeChangeResult {
	changed: boolean;
	previousMode: GatewayMode;
	mode: GatewayMode;
	experimentGroup: string;
	persisted: boolean;
	persistError?: string;
}
