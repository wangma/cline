import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	AcceptanceCheck,
	GatewayConfigFile,
	GatewayLimitsConfig,
	ResolvedGatewayConfig,
	RiskLevel,
} from "./types";

const RISK_LEVELS: readonly RiskLevel[] = ["L0", "L1", "L2", "L3", "L4"];
const JUDGE_STAGES: readonly ResolvedGatewayConfig["judge"]["stage"][] = [
	"off",
	"shadow",
	"assist",
	"auto",
];

export function defaultLimits(): Required<GatewayLimitsConfig> {
	return {
		diskMinFreePercent: 10,
		memoryMinFreePercent: 10,
		maxCommandsPerSession: 200,
		acceptanceEveryCommands: 25,
		acceptanceEveryMinutes: 30,
		acceptFailureThreshold: 2,
		ticketTtlMinutes: 30,
		ticketMaxUses: 3,
	};
}

export function defaultJudgeConfig(): ResolvedGatewayConfig["judge"] {
	return {
		stage: "off",
		baseUrl: "http://127.0.0.1:11434/v1",
		model: "qwen2.5:1.5b-instruct",
		apiKeyEnv: "CLINE_HUB_GATEWAY_JUDGE_KEY",
		confidenceThreshold: 0.75,
		timeoutMs: 3_000,
	};
}

export function resolveGatewayConfigPath(
	options: { env?: NodeJS.ProcessEnv } = {},
): string {
	const env = options.env ?? process.env;
	const override = env.CLINE_HUB_GATEWAY_CONFIG?.trim();
	if (override) return override;
	const hubHome =
		env.CLINE_HUB_HOME?.trim() || path.join(os.homedir(), ".cline-hub");
	return path.join(hubHome, "gateway.json");
}

export function defaultGatewayConfig(
	configPath?: string,
): ResolvedGatewayConfig {
	return {
		enabled: false,
		denyPatterns: [],
		askHumanPatterns: [],
		allowRules: [],
		allowedHosts: [],
		limits: defaultLimits(),
		judge: defaultJudgeConfig(),
		acceptanceChecks: [],
		source: {
			...(configPath ? { path: configPath } : {}),
			loaded: false,
			warnings: [],
		},
	};
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function compilePattern(
	source: string,
	label: string,
	flags: string,
	warnings: string[],
): RegExp | undefined {
	try {
		return new RegExp(source, flags);
	} catch (error) {
		warnings.push(
			`invalid ${label} pattern ${JSON.stringify(source)}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return undefined;
	}
}

function compileStringList(
	value: unknown,
	label: string,
	warnings: string[],
): RegExp[] {
	const entries = Array.isArray(value)
		? value
		: typeof value === "string"
			? [value]
			: [];
	const patterns: RegExp[] = [];
	for (const entry of entries) {
		const source = asNonEmptyString(entry);
		if (!source) {
			warnings.push(`ignored empty ${label} pattern`);
			continue;
		}
		const compiled = compilePattern(source, label, "i", warnings);
		if (compiled) patterns.push(compiled);
	}
	return patterns;
}

function parseRiskLevel(value: unknown): RiskLevel | undefined {
	return typeof value === "string" &&
		(RISK_LEVELS as readonly string[]).includes(value)
		? (value as RiskLevel)
		: undefined;
}

function parseLimits(
	value: unknown,
	warnings: string[],
): Required<GatewayLimitsConfig> {
	const limits = defaultLimits();
	const record = asRecord(value);
	if (!record) return limits;
	for (const key of Object.keys(limits) as Array<keyof GatewayLimitsConfig>) {
		const raw = record[key];
		if (raw === undefined) continue;
		const numeric = asFiniteNumber(raw);
		if (numeric === undefined || numeric < 0) {
			warnings.push(`limits.${key} must be a non-negative number`);
			continue;
		}
		if (key === "diskMinFreePercent" || key === "memoryMinFreePercent") {
			limits[key] = Math.min(100, Math.max(0, numeric));
			continue;
		}
		limits[key] = Math.max(0, Math.floor(numeric));
	}
	return limits;
}

function parseJudge(
	value: unknown,
	warnings: string[],
): ResolvedGatewayConfig["judge"] {
	const judge = defaultJudgeConfig();
	const record = asRecord(value);
	if (!record) return judge;
	const stage = asNonEmptyString(record.stage)?.toLowerCase();
	if (stage) {
		if ((JUDGE_STAGES as readonly string[]).includes(stage)) {
			judge.stage = stage as ResolvedGatewayConfig["judge"]["stage"];
		} else {
			warnings.push(
				`judge.stage must be one of ${JUDGE_STAGES.join(", ")}; staying off`,
			);
		}
	}
	const baseUrl = asNonEmptyString(record.baseUrl);
	if (baseUrl) judge.baseUrl = baseUrl.replace(/\/+$/, "");
	const model = asNonEmptyString(record.model);
	if (model) judge.model = model;
	const apiKeyEnv = asNonEmptyString(record.apiKeyEnv);
	if (apiKeyEnv) judge.apiKeyEnv = apiKeyEnv;
	const threshold = asFiniteNumber(record.confidenceThreshold);
	if (threshold !== undefined) {
		if (threshold < 0 || threshold > 1) {
			warnings.push("judge.confidenceThreshold must be between 0 and 1");
		} else {
			judge.confidenceThreshold = threshold;
		}
	}
	const timeoutMs = asFiniteNumber(record.timeoutMs);
	if (timeoutMs !== undefined && timeoutMs > 0) {
		judge.timeoutMs = Math.floor(timeoutMs);
	}
	return judge;
}

function parseAllowRules(
	value: unknown,
	warnings: string[],
): ResolvedGatewayConfig["allowRules"] {
	const entries = Array.isArray(value) ? value : [];
	const rules: ResolvedGatewayConfig["allowRules"] = [];
	let index = 0;
	for (const entry of entries) {
		index += 1;
		const record = asRecord(entry);
		const patternSource = asNonEmptyString(record?.pattern);
		if (!record || !patternSource) {
			warnings.push(`allowRules[${index - 1}] is missing a pattern`);
			continue;
		}
		const pattern = compilePattern(
			patternSource,
			`allowRules[${index - 1}]`,
			"i",
			warnings,
		);
		if (!pattern) continue;
		const level = parseRiskLevel(record.level);
		if (record.level !== undefined && !level) {
			warnings.push(
				`allowRules[${index - 1}].level must be one of ${RISK_LEVELS.join(", ")}`,
			);
		}
		rules.push({
			id: asNonEmptyString(record.id) ?? `allow-rule-${index}`,
			pattern,
			reason: asNonEmptyString(record.reason) ?? "operator allow rule",
			level: level ?? "L2",
		});
	}
	return rules;
}

function parseAcceptanceChecks(
	value: unknown,
	warnings: string[],
): AcceptanceCheck[] {
	const entries = Array.isArray(value) ? value : [];
	const checks: AcceptanceCheck[] = [];
	let index = 0;
	for (const entry of entries) {
		index += 1;
		const record = asRecord(entry);
		const command = asNonEmptyString(record?.command);
		if (!record || !command) {
			warnings.push(`acceptanceChecks[${index - 1}] is missing a command`);
			continue;
		}
		const timeoutMs = asFiniteNumber(record.timeoutMs);
		checks.push({
			id: asNonEmptyString(record.id) ?? `check-${index}`,
			label: asNonEmptyString(record.label) ?? command,
			command,
			...(timeoutMs !== undefined && timeoutMs > 0
				? { timeoutMs: Math.floor(timeoutMs) }
				: {}),
			...(typeof record.required === "boolean"
				? { required: record.required }
				: {}),
		});
	}
	return checks;
}

export function parseGatewayConfig(
	raw: unknown,
	source?: { path?: string },
): ResolvedGatewayConfig {
	const defaults = defaultGatewayConfig(source?.path);
	const record = asRecord(raw);
	if (!record) {
		defaults.source.warnings.push("gateway config must be a JSON object");
		return defaults;
	}
	const warnings = defaults.source.warnings;
	const config = record as GatewayConfigFile;
	const enabled =
		typeof config.enabled === "boolean" ? config.enabled : defaults.enabled;
	const allowedHosts = Array.isArray(config.allowedHosts)
		? config.allowedHosts
				.map((host) => asNonEmptyString(host))
				.filter((host): host is string => Boolean(host))
		: defaults.allowedHosts;
	return {
		enabled,
		denyPatterns: compileStringList(config.denyPatterns, "deny", warnings),
		askHumanPatterns: compileStringList(
			config.askHumanPatterns,
			"askHuman",
			warnings,
		),
		allowRules: parseAllowRules(config.allowRules, warnings),
		allowedHosts,
		limits: parseLimits(config.limits, warnings),
		judge: parseJudge(config.judge, warnings),
		acceptanceChecks: parseAcceptanceChecks(config.acceptanceChecks, warnings),
		source: {
			...(source?.path ? { path: source.path } : {}),
			loaded: true,
			warnings,
		},
	};
}

function applyEnvEnabledOverride(
	config: ResolvedGatewayConfig,
	env: NodeJS.ProcessEnv,
): ResolvedGatewayConfig {
	const envEnabled = env.CLINE_HUB_GATEWAY_ENABLED?.trim().toLowerCase();
	if (envEnabled === "1" || envEnabled === "true") {
		config.enabled = true;
	} else if (envEnabled === "0" || envEnabled === "false") {
		config.enabled = false;
	}
	return config;
}

export function loadGatewayConfig(
	options: { path?: string; env?: NodeJS.ProcessEnv } = {},
): ResolvedGatewayConfig {
	const configPath =
		options.path ?? resolveGatewayConfigPath({ env: options.env });
	const env = options.env ?? process.env;
	let text: string;
	try {
		text = fs.readFileSync(configPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") {
			return applyEnvEnabledOverride(
				defaultGatewayConfig(configPath),
				env,
			);
		}
		const config = defaultGatewayConfig(configPath);
		config.source.error =
			error instanceof Error ? error.message : String(error);
		return applyEnvEnabledOverride(config, env);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		const config = defaultGatewayConfig(configPath);
		config.source.error = `invalid JSON: ${
			error instanceof Error ? error.message : String(error)
		}`;
		return applyEnvEnabledOverride(config, env);
	}
	const config = parseGatewayConfig(parsed, { path: configPath });
	return applyEnvEnabledOverride(config, env);
}
