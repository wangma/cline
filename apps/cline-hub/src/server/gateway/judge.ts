import type {
	JudgeOutcome,
	ResolvedGatewayConfig,
	RiskLevel,
} from "./types";

export interface JudgeRequest {
	commands: string[];
	level: RiskLevel;
	reasons: string[];
	categories: string[];
	workspaceRoot: string;
	cwd?: string;
	toolName?: string;
	approvalMode: string;
}

const JUDGE_SYSTEM_PROMPT = [
	"You are the local approval judge for a command gateway on a developer machine.",
	"You only ever see gray-zone commands the deterministic policy could not decide.",
	"Decisions: auto_approve (safe, reversible, stays inside the workspace), escalate (anything uncertain or risky), deny (destructive or disallowed).",
	"Never auto_approve sudo, credential reads, writes outside the workspace, destructive global commands, or publishing.",
	'Reply with a single JSON object: {"in_task_scope":true,"policy_violations":[],"decision":"auto_approve|escalate|deny","risk_level":"L0|L1|L2|L3","confidence":0.0,"reasons":["..."],"required_checks":["..."],"rollback_advice":"..."}.',
].join(" ");

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function parseDecision(value: unknown): JudgeOutcome["decision"] | undefined {
	if (value === "allow" || value === "auto_approve") return "allow";
	if (value === "ask_human" || value === "escalate") return "ask_human";
	if (value === "deny") return "deny";
	return undefined;
}

function parseRiskLevel(value: unknown): RiskLevel | undefined {
	return value === "L0" ||
		value === "L1" ||
		value === "L2" ||
		value === "L3" ||
		value === "L4"
		? value
		: undefined;
}

function extractJsonObject(text: string): unknown {
	const cleaned = text
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "");
	try {
		return JSON.parse(cleaned);
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start < 0 || end <= start) return undefined;
		try {
			return JSON.parse(cleaned.slice(start, end + 1));
		} catch {
			return undefined;
		}
	}
}

function clampConfidence(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	if (value < 0 || value > 1) return undefined;
	return value;
}

/**
 * Calls an OpenAI-compatible local endpoint (e.g. Ollama `/v1`) for a
 * gray-zone second opinion. Failures are reported as an errored outcome and
 * never treated as an allow.
 */
export async function runJudge(
	config: ResolvedGatewayConfig["judge"],
	request: JudgeRequest,
	options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<JudgeOutcome> {
	if (config.stage === "off") {
		return { stage: "off", called: false };
	}
	const startedAt = Date.now();
	const env = options.env ?? process.env;
	const fetchImpl = options.fetchImpl ?? fetch;
	const apiKey = env[config.apiKeyEnv]?.trim();
	const controller = new AbortController();
	const timeoutMs =
		Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
			? config.timeoutMs
			: 8_000;
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
			},
			body: JSON.stringify({
				model: config.model,
				temperature: 0,
				stream: false,
				messages: [
					{ role: "system", content: JUDGE_SYSTEM_PROMPT },
					{ role: "user", content: JSON.stringify(request) },
				],
			}),
			signal: controller.signal,
		});
		const durationMs = Date.now() - startedAt;
		if (!response.ok) {
			return {
				stage: config.stage,
				called: true,
				model: config.model,
				durationMs,
				error: `judge endpoint returned HTTP ${response.status}`,
			};
		}
		const payload = (await response.json()) as {
			choices?: Array<{ message?: { content?: unknown } }>;
		};
		const rawContent = payload.choices?.[0]?.message?.content;
		const content =
			typeof rawContent === "string"
				? rawContent
				: rawContent !== undefined
					? JSON.stringify(rawContent)
					: "";
		const parsed = extractJsonObject(content);
		if (!parsed || typeof parsed !== "object") {
			return {
				stage: config.stage,
				called: true,
				model: config.model,
				durationMs,
				error: "judge response was not valid JSON",
			};
		}
		const record = parsed as Record<string, unknown>;
		let decision = parseDecision(record.decision);
		if (!decision) {
			return {
				stage: config.stage,
				called: true,
				model: config.model,
				durationMs,
				error: "judge response did not include a valid decision",
			};
		}
		const policyViolations = Array.isArray(record.policy_violations)
			? record.policy_violations
					.filter((entry): entry is string => typeof entry === "string")
					.map((entry) => entry.trim())
					.filter(Boolean)
			: [];
		let reason = stringList(record.reasons).join("; ");
		if (!reason && typeof record.reason === "string") {
			reason = record.reason.trim();
		}
		if (policyViolations.length > 0) {
			decision = "deny";
			reason = reason || `policy violations: ${policyViolations.join("; ")}`;
		} else if (record.in_task_scope === false) {
			decision = "ask_human";
			reason = reason || "command is outside the approved task scope";
		}
		const constraints = Array.isArray(record.required_checks)
			? stringList(record.required_checks)
			: stringList(record.constraints);
		const rollback =
			(typeof record.rollback_advice === "string" && record.rollback_advice.trim()) ||
			(typeof record.rollback === "string" && record.rollback.trim()) ||
			"";
		return {
			stage: config.stage,
			called: true,
			model: config.model,
			durationMs,
			decision,
			confidence: clampConfidence(record.confidence),
			riskLevel: parseRiskLevel(record.risk_level),
			reason: reason || undefined,
			rollback: rollback || undefined,
			...(constraints.length > 0 ? { constraints } : {}),
		};
	} catch (error) {
		return {
			stage: config.stage,
			called: true,
			model: config.model,
			durationMs: Date.now() - startedAt,
			error: error instanceof Error ? error.message : String(error),
		};
	} finally {
		clearTimeout(timer);
	}
}
