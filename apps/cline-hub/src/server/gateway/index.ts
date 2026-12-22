import { randomUUID } from "node:crypto";
import { logGatewayModeChange } from "../activity-log";
import type { ApprovalMode, ParsedCommand } from "../approval-policy";
import { runAcceptanceChecks } from "./acceptance";
import { appendAuditRecord, resolveAuditPath } from "./audit";
import { classifyCommand, mergeClassifications } from "./classify";
import {
	loadGatewayConfig,
	loadGatewayState,
	normalizeGatewayConfigMode,
	resolveGatewayStatePath,
	saveGatewayState,
} from "./config";
import { runJudge } from "./judge";
import { probeEnvironment } from "./probe";
import { GatewayTicketStore, resolveTicketStorePath } from "./tickets";
import type {
	AcceptanceResult,
	CommandClassification,
	EnvironmentProbeResult,
	GatewayAction,
	GatewayConstraint,
	GatewayContext,
	GatewayStatusPayload,
	GatewayTicket,
	GatewayVerdict,
	JudgeOutcome,
	ResolvedGatewayConfig,
	RiskLevel,
} from "./types";
import {
	defaultExperimentGroup,
	type GatewayAuditRecord,
	type GatewayMode,
	type GatewayModeAuditRecord,
	type GatewayModeChangeResult,
	type GatewayModeSource,
	type GatewayPersistedState,
	normalizeExperimentGroup,
	parseGatewayMode,
} from "./types";

export * from "./acceptance";
export * from "./audit";
export * from "./classify";
export * from "./config";
export * from "./judge";
export * from "./probe";
export * from "./redaction";
export * from "./tickets";
export * from "./types";

export interface GatewayRuntimeOptions {
	env?: NodeJS.ProcessEnv;
	config?: ResolvedGatewayConfig;
	now?: () => Date;
	fetchImpl?: typeof fetch;
	probe?: typeof probeEnvironment;
	judge?: typeof runJudge;
	/** Set to false to disable audit writes (used by tests). */
	audit?: boolean;
	auditPath?: string;
	ticketStorePath?: string | null;
	/** Set to null to disable reading/writing the mobile control state file. */
	statePath?: string | null;
}

export interface GatewayEvaluateInput {
	sessionId: string;
	approvalMode: ApprovalMode;
	commands: ParsedCommand[];
	context: GatewayContext;
	toolName?: string;
	config?: ResolvedGatewayConfig;
}

export interface GatewayEvaluation {
	verdict: GatewayVerdict;
	classification: CommandClassification;
	segmentClassifications: CommandClassification[];
	config: ResolvedGatewayConfig;
	environment?: EnvironmentProbeResult;
}

export interface GatewayTicketRequest {
	sessionId: string;
	command: string;
	level: RiskLevel;
	reason: string;
}

export interface GatewayAuditInput {
	id?: string;
	sessionId: string;
	platform: string;
	toolName: string;
	workspaceRoot: string;
	cwd: string;
	approvalMode: ApprovalMode;
	mode?: GatewayMode;
	experimentGroup?: string;
	configVersion?: number;
	legacyDecision?: string;
	legacyReason?: string;
	shadow?: boolean;
	verdict: GatewayVerdict;
	commands: string[];
	finalDecision: GatewayAction;
	resolution: GatewayAuditRecord["resolution"];
	resolvedBy: GatewayAuditRecord["resolvedBy"];
	waitMs?: number;
	ticketId?: string;
	segments?: GatewayAuditRecord["segments"];
	now?: Date;
}

export function normalizeTicketCommand(command: string): string {
	return command.trim().replace(/\s+/g, " ");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function commandText(command: ParsedCommand): string {
	return command.kind === "shell"
		? command.command
		: [command.command, ...command.args].join(" ");
}

function firstPatternHit(
	patterns: RegExp[],
	commands: string[],
): { index: number; pattern: RegExp } | undefined {
	for (let index = 0; index < patterns.length; index += 1) {
		const pattern = patterns[index];
		if (commands.some((command) => pattern.test(command))) {
			return { index, pattern };
		}
	}
	return undefined;
}

function riskRank(level: RiskLevel): number {
	return ["L0", "L1", "L2", "L3", "L4"].indexOf(level);
}

export function buildGatewayAuditRecord(
	input: GatewayAuditInput,
): GatewayAuditRecord {
	const { verdict } = input;
	return {
		id: input.id ?? randomUUID(),
		timestamp: (input.now ?? new Date()).toISOString(),
		...(input.mode ? { mode: input.mode } : {}),
		...(input.experimentGroup
			? { experimentGroup: input.experimentGroup }
			: {}),
		...(input.configVersion !== undefined
			? { configVersion: input.configVersion }
			: {}),
		...(input.legacyDecision ? { legacyDecision: input.legacyDecision } : {}),
		...(input.legacyReason ? { legacyReason: input.legacyReason } : {}),
		...(input.shadow ? { shadow: true } : {}),
		sessionId: input.sessionId,
		platform: input.platform,
		toolName: input.toolName,
		workspaceRoot: input.workspaceRoot,
		cwd: input.cwd,
		approvalMode: input.approvalMode,
		level: verdict.level,
		decision: verdict.decision,
		finalDecision: input.finalDecision,
		resolution: input.resolution,
		resolvedBy: input.resolvedBy,
		...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
		reasons: verdict.reasons,
		constraints: verdict.constraints,
		rollback: verdict.rollback,
		categories: verdict.categories,
		...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
		origin: verdict.origin,
		...(verdict.gray ? { gray: true } : {}),
		...(verdict.judge ? { judge: verdict.judge } : {}),
		...((input.ticketId ?? verdict.ticketId)
			? { ticketId: input.ticketId ?? verdict.ticketId }
			: {}),
		commands: input.commands,
		...(input.segments ? { segments: input.segments } : {}),
	};
}

/**
 * Stateful gateway runtime: owns the resolved config, ticket store, session
 * counters, environment probe cache, and the last acceptance run.
 */
export class GatewayRuntime {
	readonly env: NodeJS.ProcessEnv;
	private resolvedConfig: ResolvedGatewayConfig;
	private readonly now: () => Date;
	private readonly fetchImpl?: typeof fetch;
	private readonly probe: typeof probeEnvironment;
	private readonly judgeRunner: typeof runJudge;
	private readonly auditEnabled: boolean;
	readonly auditPath: string;
	readonly tickets: GatewayTicketStore;
	private readonly commandsInSession: Record<string, number> = {};
	private lastEnvironment: EnvironmentProbeResult | undefined;
	private lastAcceptance: AcceptanceResult | undefined;
	private modeValue: GatewayMode;
	private modeSourceValue: GatewayModeSource;
	private readonly lockedValue: boolean;
	private readonly statePathValue: string | null;
	private persistedState: GatewayPersistedState | undefined;
	private persistErrorValue: string | undefined;
	private readonly envGroup: string | undefined;
	private readonly stateWarnings: string[];

	constructor(options: GatewayRuntimeOptions = {}) {
		this.env = options.env ?? process.env;
		this.resolvedConfig = normalizeGatewayConfigMode(
			options.config ?? loadGatewayConfig({ env: this.env }),
		);
		this.now = options.now ?? (() => new Date());
		this.fetchImpl = options.fetchImpl;
		this.probe = options.probe ?? probeEnvironment;
		this.judgeRunner = options.judge ?? runJudge;
		this.auditEnabled = options.audit ?? true;
		this.auditPath = options.auditPath ?? resolveAuditPath(this.env);
		this.tickets = new GatewayTicketStore({
			path:
				options.ticketStorePath !== undefined
					? options.ticketStorePath
					: resolveTicketStorePath(this.env),
			now: () => this.now().getTime(),
		});
		this.lockedValue = isLockedEnv(this.env);
		this.statePathValue =
			options.statePath === null
				? null
				: (options.statePath ?? resolveGatewayStatePath({ env: this.env }));
		const envGroup = normalizeExperimentGroup(this.env.CLINE_HUB_GATEWAY_GROUP);
		this.envGroup = envGroup.ok && envGroup.value ? envGroup.value : undefined;
		this.stateWarnings = [];
		let persistedState: GatewayPersistedState | undefined;
		if (!this.lockedValue && this.statePathValue) {
			const loaded = loadGatewayState({ path: this.statePathValue });
			this.stateWarnings.push(...loaded.warnings);
			if (loaded.error) {
				this.stateWarnings.push(`gateway state ignored: ${loaded.error}`);
			}
			if (loaded.loaded && loaded.state) persistedState = loaded.state;
		}
		this.persistedState = persistedState;
		if (this.lockedValue) {
			this.modeValue = this.resolvedConfig.mode;
			this.modeSourceValue = "lock";
		} else if (persistedState?.mode) {
			this.modeValue = persistedState.mode;
			this.modeSourceValue = "state";
		} else {
			this.modeValue = this.resolvedConfig.mode;
			this.modeSourceValue =
				this.resolvedConfig.source.modeSource === "env"
					? "env"
					: this.resolvedConfig.source.modeSource === "config"
						? "config"
						: "default";
		}
		this.resolvedConfig.mode = this.modeValue;
		this.resolvedConfig.enabled = this.modeValue !== "off";
	}

	get config(): ResolvedGatewayConfig {
		return this.resolvedConfig;
	}

	get enabled(): boolean {
		return this.modeValue !== "off";
	}

	get mode(): GatewayMode {
		return this.modeValue;
	}

	get modeSource(): GatewayModeSource {
		return this.modeSourceValue;
	}

	get locked(): boolean {
		return this.lockedValue;
	}

	get configVersion(): number {
		return this.resolvedConfig.version;
	}

	get experimentGroup(): string {
		if (this.lockedValue) {
			return this.envGroup ?? defaultExperimentGroup(this.modeValue);
		}
		return (
			this.persistedState?.experimentGroup ??
			this.envGroup ??
			defaultExperimentGroup(this.modeValue)
		);
	}

	get statePath(): string | undefined {
		return this.statePathValue ?? undefined;
	}

	get persistError(): string | undefined {
		return this.persistErrorValue;
	}

	recordAudit(record: GatewayAuditRecord): {
		ok: boolean;
		path: string;
		error?: string;
	} {
		if (!this.auditEnabled) return { ok: true, path: this.auditPath };
		return appendAuditRecord(record, { path: this.auditPath });
	}

	/**
	 * Applies a mode/group change immediately in memory, then persists it to
	 * gateway-state.json. Persistence failures never undo an emergency off.
	 */
	setMode(
		modeInput: unknown,
		options: { experimentGroup?: string | null; updatedBy?: string } = {},
	): GatewayModeChangeResult {
		const mode = parseGatewayMode(modeInput);
		if (!mode) {
			throw gatewayControlError(
				"invalid_mode",
				"mode must be one of off, shadow, active",
			);
		}
		if (this.lockedValue) {
			throw gatewayControlError(
				"gateway_locked",
				"gateway mode is locked by CLINE_HUB_GATEWAY_LOCK",
			);
		}
		let nextGroup: string | undefined;
		if (options.experimentGroup === undefined) {
			nextGroup = this.persistedState?.experimentGroup;
		} else if (
			options.experimentGroup === null ||
			options.experimentGroup.trim() === ""
		) {
			nextGroup = undefined;
		} else {
			const normalized = normalizeExperimentGroup(options.experimentGroup);
			if (!normalized.ok || !normalized.value) {
				throw gatewayControlError(
					"invalid_experiment_group",
					"experimentGroup must be a single-line string of at most 64 characters",
				);
			}
			nextGroup = normalized.value;
		}
		const previousMode = this.modeValue;
		const previousGroup = this.experimentGroup;
		const nextState: GatewayPersistedState = {
			version: 1,
			mode,
			...(nextGroup ? { experimentGroup: nextGroup } : {}),
			updatedAt: this.now().toISOString(),
			updatedBy: options.updatedBy?.trim() || "unknown",
		};
		this.modeValue = mode;
		this.resolvedConfig.mode = mode;
		this.resolvedConfig.enabled = mode !== "off";
		this.modeSourceValue = "state";
		this.persistedState = nextState;
		let persisted = false;
		let persistError: string | undefined;
		if (this.statePathValue) {
			const saved = saveGatewayState(nextState, {
				path: this.statePathValue,
			});
			if (saved.ok) {
				persisted = true;
				this.persistErrorValue = undefined;
			} else {
				persistError = saved.error;
				this.persistErrorValue = saved.error;
			}
		} else {
			persistError = "state file disabled";
			this.persistErrorValue = persistError;
		}
		const changed =
			previousMode !== mode || previousGroup !== this.experimentGroup;
		const auditRecord: GatewayModeAuditRecord = {
			type: "gateway_mode_changed",
			id: randomUUID(),
			timestamp: this.now().toISOString(),
			previousMode,
			mode,
			experimentGroup: this.experimentGroup,
			configVersion: this.configVersion,
			updatedBy: nextState.updatedBy ?? "unknown",
			locked: false,
			...(persistError ? { persistError } : {}),
		};
		try {
			if (this.auditEnabled) {
				appendAuditRecord(auditRecord, { path: this.auditPath });
			}
		} catch {
			// Audit writes are best-effort.
		}
		try {
			logGatewayModeChange({
				timestamp: this.now(),
				previousMode,
				mode,
				experimentGroup: this.experimentGroup,
				configVersion: this.configVersion,
				updatedBy: nextState.updatedBy ?? "unknown",
				...(persistError ? { persistError } : {}),
			});
		} catch {
			// Daily activity logs are best-effort too.
		}
		return {
			changed,
			previousMode,
			mode,
			experimentGroup: this.experimentGroup,
			persisted,
			...(persistError ? { persistError } : {}),
		};
	}

	private probeEnvironmentNow(
		workspaceRoot: string,
		config: ResolvedGatewayConfig,
		storeResult = true,
	): EnvironmentProbeResult {
		let result: EnvironmentProbeResult;
		try {
			result = this.probe({
				targetPath: workspaceRoot,
				minDiskFreePercent: config.limits.diskMinFreePercent,
				minMemoryFreePercent: config.limits.memoryMinFreePercent,
				now: this.now,
			});
		} catch (error) {
			result = {
				timestamp: this.now().toISOString(),
				ok: false,
				targetPath: workspaceRoot,
				reasons: [
					`environment probe failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				],
			};
		}
		if (storeResult) this.lastEnvironment = result;
		return result;
	}

	/** Creates a bounded reuse ticket after a human approved an L2 command. */
	createTicket(input: GatewayTicketRequest): GatewayTicket | undefined {
		const config = this.resolvedConfig;
		if (this.modeValue !== "active") return undefined;
		if (input.level === "L3" || input.level === "L4") return undefined;
		const normalizedCommand = normalizeTicketCommand(input.command);
		if (!normalizedCommand) return undefined;
		return this.tickets.create({
			sessionId: input.sessionId,
			pattern: `^${escapeRegExp(normalizedCommand)}$`,
			normalizedCommand,
			level: input.level,
			reason: input.reason,
			ttlMs: Math.max(1, config.limits.ticketTtlMinutes) * 60_000,
			maxUses: Math.max(1, config.limits.ticketMaxUses),
		});
	}

	private async invokeJudge(
		config: ResolvedGatewayConfig,
		input: GatewayEvaluateInput,
		commands: string[],
		classification: CommandClassification,
	): Promise<JudgeOutcome> {
		return this.judgeRunner(
			config.judge,
			{
				commands,
				level: classification.level,
				reasons: classification.reasons,
				categories: classification.categories,
				workspaceRoot: input.context.workspaceRoot,
				cwd: input.context.cwd,
				...(input.toolName ? { toolName: input.toolName } : {}),
				approvalMode: input.approvalMode,
			},
			{
				env: this.env,
				...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
			},
		);
	}

	async evaluate(input: GatewayEvaluateInput): Promise<GatewayEvaluation> {
		const config = input.config ?? this.resolvedConfig;
		const mode = this.modeValue;
		const shadow = mode === "shadow";
		const context: GatewayContext = {
			...input.context,
			allowedHosts: input.context.allowedHosts ?? config.allowedHosts,
		};
		const commandStrings = input.commands.map(commandText);
		const classifications = input.commands.map((command) =>
			classifyCommand(command, context),
		);
		const classification = mergeClassifications(
			classifications.map((entry) => entry.classification),
		);
		const segmentClassifications = classifications.flatMap(
			(entry) => entry.segmentClassifications,
		);
		const reasons = [...classification.reasons];
		const constraints: GatewayConstraint[] = [...classification.constraints];
		if (mode === "off" || !config.enabled) {
			return {
				verdict: {
					decision: "ask_human",
					level: classification.level,
					reasons: [
						...reasons,
						"gateway disabled; deferring to existing approval flow",
					],
					constraints,
					rollback: classification.rollback,
					categories: classification.categories,
					origin: "default",
				},
				classification,
				segmentClassifications,
				config,
			};
		}
		const sessionCount = (this.commandsInSession[input.sessionId] ?? 0) + 1;
		if (!shadow) {
			this.commandsInSession[input.sessionId] = sessionCount;
		}

		let effectiveLevel: RiskLevel = classification.level;
		let decision: GatewayAction;
		let origin: GatewayVerdict["origin"] = "mode";
		let ruleId: string | undefined;
		let ticketId: string | undefined;
		let gray: GatewayVerdict["gray"];
		let judge: JudgeOutcome | undefined;
		let environment: EnvironmentProbeResult | undefined;
		const grayReason = reasons[0] ?? "classifier marked this command as gray";

		const denyHit = firstPatternHit(config.denyPatterns, commandStrings);
		const askHumanHit = firstPatternHit(
			config.askHumanPatterns,
			commandStrings,
		);
		const allowRule = config.allowRules.find((rule) =>
			commandStrings.some((command) => rule.pattern.test(command)),
		);

		if (classification.forbidden || classification.level === "L4") {
			decision = "deny";
			origin = "rule";
			ruleId = "risk-l4";
		} else if (denyHit) {
			decision = "deny";
			origin = "rule";
			ruleId = `deny-${denyHit.index + 1}`;
			reasons.push(`operator deny pattern matched: ${denyHit.pattern.source}`);
		} else if (classification.requiresHuman || classification.level === "L3") {
			decision = "ask_human";
			origin = "rule";
			if (!reasons.some((reason) => /human approval required/i.test(reason))) {
				reasons.push("human approval required");
			}
		} else if (askHumanHit) {
			decision = "ask_human";
			origin = "rule";
			ruleId = `ask-${askHumanHit.index + 1}`;
			reasons.push(
				`operator askHuman pattern matched: ${askHumanHit.pattern.source}`,
			);
		} else if (allowRule) {
			effectiveLevel = allowRule.level;
			origin = "rule";
			ruleId = allowRule.id;
			reasons.push(`operator allow rule ${allowRule.id}: ${allowRule.reason}`);
			if (riskRank(effectiveLevel) >= riskRank("L3")) {
				decision = effectiveLevel === "L4" ? "deny" : "ask_human";
			} else {
				decision = constraints.length > 0 ? "allow_with_constraints" : "allow";
			}
		} else if (riskRank(effectiveLevel) <= riskRank("L1")) {
			decision = constraints.length > 0 ? "allow_with_constraints" : "allow";
			origin = "mode";
		} else if (effectiveLevel === "L2") {
			if (!classification.gray) {
				decision = constraints.length > 0 ? "allow_with_constraints" : "allow";
				origin = "mode";
			} else {
				gray = { reason: grayReason, classifications: segmentClassifications };
				const normalizedCommand = commandStrings
					.map(normalizeTicketCommand)
					.join(" ");
				const ticket = shadow
					? this.tickets.peek({
							sessionId: input.sessionId,
							normalizedCommand,
						})
					: this.tickets.consume({
							sessionId: input.sessionId,
							normalizedCommand,
						});
				if (ticket) {
					decision = "allow";
					origin = "ticket";
					ticketId = ticket.id;
					reasons.push(`reused approval ticket ${ticket.id}`);
				} else if (config.judge.stage === "off") {
					decision = "ask_human";
					origin = "mode";
					reasons.push("gray-zone command requires human approval");
				} else {
					judge = await this.invokeJudge(
						config,
						input,
						commandStrings,
						classification,
					);
					const judged = resolveJudgeOutcome(config, judge);
					decision = judged.decision;
					origin = judged.origin;
					if (judged.reason) reasons.push(judged.reason);
					if (
						judge.riskLevel &&
						riskRank(judge.riskLevel) > riskRank(effectiveLevel)
					) {
						effectiveLevel = judge.riskLevel;
					}
					if (riskRank(effectiveLevel) >= riskRank("L3")) {
						decision = "ask_human";
						origin = "mode";
						reasons.push(
							`judge raised risk to ${effectiveLevel}; human approval required`,
						);
					}
				}
			}
		} else {
			decision = "deny";
			origin = "rule";
		}
		const autoAllowed =
			decision === "allow" || decision === "allow_with_constraints";
		if (autoAllowed) {
			environment = this.probeEnvironmentNow(
				context.workspaceRoot || context.cwd,
				config,
				!shadow,
			);
			if (!environment.ok) {
				decision = "ask_human";
				origin = "mode";
				reasons.push(
					`environment guard blocked auto-approval: ${environment.reasons.join("; ")}`,
				);
			} else if (sessionCount > config.limits.maxCommandsPerSession) {
				decision = "ask_human";
				origin = "mode";
				reasons.push(
					`session command limit exceeded (${sessionCount}/${config.limits.maxCommandsPerSession})`,
				);
			}
		}

		return {
			verdict: {
				decision,
				level: effectiveLevel,
				reasons,
				constraints,
				rollback: classification.rollback,
				categories: classification.categories,
				...(ruleId ? { ruleId } : {}),
				origin,
				...(ticketId ? { ticketId } : {}),
				...(gray ? { gray } : {}),
				...(judge ? { judge } : {}),
			},
			classification,
			segmentClassifications,
			config,
			...(environment ? { environment } : {}),
		};
	}

	runAcceptance(workspaceRoot: string): Promise<AcceptanceResult> {
		return runAcceptanceChecks(this.resolvedConfig.acceptanceChecks, {
			workspaceRoot,
			now: this.now,
		}).then((result) => {
			this.lastAcceptance = result;
			return result;
		});
	}

	status(): GatewayStatusPayload {
		const config = this.resolvedConfig;
		return {
			enabled: this.modeValue !== "off",
			mode: this.modeValue,
			modeSource: this.modeSourceValue,
			locked: this.lockedValue,
			experimentGroup: this.experimentGroup,
			configVersion: config.version,
			...(this.statePathValue ? { statePath: this.statePathValue } : {}),
			...(this.persistErrorValue
				? { persistError: this.persistErrorValue }
				: {}),
			...(config.source.path ? { configPath: config.source.path } : {}),
			configLoaded: config.source.loaded,
			...(config.source.error ? { configError: config.source.error } : {}),
			configWarnings: [...config.source.warnings, ...this.stateWarnings],
			judgeStage: config.judge.stage,
			auditPath: this.auditPath,
			tickets: this.tickets.counts(),
			commandsInSession: { ...this.commandsInSession },
			...(this.lastEnvironment ? { environment: this.lastEnvironment } : {}),
			...(this.lastAcceptance ? { lastAcceptance: this.lastAcceptance } : {}),
		};
	}
}

function resolveJudgeOutcome(
	config: ResolvedGatewayConfig,
	judge: JudgeOutcome,
): {
	decision: GatewayAction;
	origin: GatewayVerdict["origin"];
	reason?: string;
} {
	if (judge.error) {
		return {
			decision: "ask_human",
			origin: "mode",
			reason: `judge failed: ${judge.error}`,
		};
	}
	if (config.judge.stage === "shadow") {
		const suggestion = judge.decision
			? ` (shadow suggestion: ${judge.decision}${
					judge.confidence !== undefined
						? ` @ ${Math.round(judge.confidence * 100)}%`
						: ""
				})`
			: "";
		return {
			decision: "ask_human",
			origin: "mode",
			reason: `judge shadow mode${suggestion}; human approval required`,
		};
	}
	const confident =
		judge.confidence !== undefined &&
		judge.confidence >= config.judge.confidenceThreshold;
	if (confident && judge.decision === "allow") {
		return {
			decision: "allow",
			origin: "judge",
			reason: judge.reason
				? `judge allowed gray-zone command: ${judge.reason}`
				: "judge allowed gray-zone command",
		};
	}
	if (confident && judge.decision === "deny") {
		return {
			decision: "deny",
			origin: "judge",
			reason: judge.reason
				? `judge denied gray-zone command: ${judge.reason}`
				: "judge denied gray-zone command",
		};
	}
	return {
		decision: "ask_human",
		origin: "mode",
		reason: "judge was not confident; human approval required",
	};
}

function isLockedEnv(env: NodeJS.ProcessEnv): boolean {
	const raw = env.CLINE_HUB_GATEWAY_LOCK?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

function gatewayControlError(code: string, message: string): Error {
	const error = new Error(message) as Error & { code?: string };
	error.code = code;
	return error;
}

let defaultRuntime: GatewayRuntime | undefined;

/** Lazily-created process-wide runtime used by the hub approval wiring. */
export function getGatewayRuntime(): GatewayRuntime {
	if (!defaultRuntime) defaultRuntime = new GatewayRuntime();
	return defaultRuntime;
}

export function setGatewayRuntime(runtime: GatewayRuntime | undefined): void {
	defaultRuntime = runtime;
}

export function reloadGatewayRuntime(
	options: GatewayRuntimeOptions = {},
): GatewayRuntime {
	defaultRuntime = new GatewayRuntime(options);
	return defaultRuntime;
}
