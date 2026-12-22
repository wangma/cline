import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractRunCommands } from "./approval-policy";
import { redactSecrets } from "./gateway/redaction";
import type {
	GatewayAction,
	GatewayMode,
	GatewayVerdict,
} from "./gateway/types";
import { defaultExperimentGroup } from "./gateway/types";

export interface ActivityLogSessionInfo {
	sessionId: string;
	title?: string;
	workspaceRoot?: string;
	cwd?: string;
}

export interface ActivityLogOptions {
	enabled: boolean;
	dir: string;
	now: () => Date;
	maxOutputChars: number;
}

export interface ActivityLogWriteResult {
	ok: boolean;
	path?: string;
	skipped?: boolean;
	error?: string;
}

export interface ApprovalActivityInput {
	timestamp?: Date;
	session: ActivityLogSessionInfo;
	toolName: string;
	toolCallId?: string;
	approvalMode: string;
	gatewayEnabled: boolean;
	gatewayMode?: GatewayMode;
	experimentGroup?: string;
	configVersion?: number;
	legacyDecision?: string;
	legacyReason?: string;
	shadow?: boolean;
	commands?: string[];
	input?: unknown;
	verdict?: GatewayVerdict;
	status: "pending" | "decided";
	approved?: boolean;
	finalDecision?: GatewayAction | string;
	resolution?: string;
	resolvedBy?: string;
	waitMs?: number;
	reason?: string;
}

export interface GatewayModeChangeActivityInput {
	timestamp?: Date;
	previousMode: GatewayMode;
	mode: GatewayMode;
	experimentGroup?: string;
	configVersion?: number;
	updatedBy: string;
	locked?: boolean;
	persistError?: string;
}

export interface CommandExecutionStartInput {
	timestamp?: Date;
	session: ActivityLogSessionInfo;
	toolName?: string;
	toolCallId?: string;
	input?: unknown;
	commands?: string[];
}

export interface CommandExecutionEndInput {
	timestamp?: Date;
	session: ActivityLogSessionInfo;
	toolName?: string;
	toolCallId?: string;
	status: "completed" | "failed";
	output?: unknown;
	error?: string;
	durationMs?: number;
}

const DEFAULT_MAX_OUTPUT_CHARS = 4_000;

export function resolveActivityLogDir(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.CLINE_HUB_ACTIVITY_LOG_DIR?.trim();
	if (override) return override;
	return path.join(os.homedir(), "GithubProject");
}

function defaultOptions(
	env: NodeJS.ProcessEnv = process.env,
): ActivityLogOptions {
	return {
		// Enablement is turned on explicitly by the hub server at startup so
		// unit tests that construct approval helpers never write to the user's
		// home directory.
		enabled: false,
		dir: resolveActivityLogDir(env),
		now: () => new Date(),
		maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
	};
}

let activeOptions = defaultOptions();

export function localDateStamp(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTimeStamp(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function resolveActivityLogPath(
	now: Date = new Date(),
	options: { dir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
	const dir = options.dir ?? resolveActivityLogDir(options.env);
	return path.join(dir, `${localDateStamp(now)}.md`);
}

export function configureActivityLog(
	options: Partial<ActivityLogOptions> & { env?: NodeJS.ProcessEnv } = {},
): ActivityLogOptions {
	const env = options.env ?? process.env;
	const dir = options.dir ?? resolveActivityLogDir(env);
	const enabled = options.enabled ?? env.CLINE_HUB_ACTIVITY_LOG !== "0";
	const maxOutputChars = Math.max(
		200,
		Math.floor(options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS),
	);
	activeOptions = {
		enabled,
		dir,
		now: options.now ?? (() => new Date()),
		maxOutputChars,
	};
	return { ...activeOptions };
}

export function resetActivityLog(): void {
	activeOptions = defaultOptions({});
}

export function isActivityLogEnabled(): boolean {
	return activeOptions.enabled;
}

function longestRun(text: string, char: string): number {
	let longest = 0;
	let current = 0;
	for (const entry of text) {
		if (entry === char) {
			current += 1;
			longest = Math.max(longest, current);
		} else {
			current = 0;
		}
	}
	return longest;
}

function cleanText(text: string): string {
	return redactSecrets(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences from captured terminal output
		text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r\n/g, "\n"),
	);
}

function inlineCode(value: string): string {
	const cleaned = cleanText(value).replace(/\s*\r?\n\s*/g, " ⏎ ");
	const fence = "`".repeat(Math.max(1, longestRun(cleaned, "`") + 1));
	const padding = cleaned.startsWith("`") || cleaned.endsWith("`") ? " " : "";
	return `${fence}${padding}${cleaned}${padding}${fence}`;
}

function fencedBlock(text: string, language = "text"): string {
	let fence = "```";
	while (text.includes(fence)) fence += "`";
	return `${fence}${language}\n${text}\n${fence}`;
}

function summarizeInput(input: unknown): string | undefined {
	if (input === undefined) return undefined;
	let raw: string;
	if (typeof input === "string") {
		raw = input;
	} else {
		try {
			raw = JSON.stringify(input) ?? String(input);
		} catch {
			raw = String(input);
		}
	}
	const cleaned = cleanText(raw.replace(/\s+/g, " ").trim());
	if (!cleaned) return undefined;
	return cleaned.length > 500 ? `${cleaned.slice(0, 500)}…` : cleaned;
}

export function commandStringsFromInput(input: unknown): string[] {
	const parsed = extractRunCommands(input);
	if (!parsed) return [];
	return parsed.map((command) =>
		command.kind === "shell"
			? command.command
			: [command.command, ...command.args].join(" "),
	);
}

function extractExitCodes(
	value: unknown,
	found: number[] = [],
	depth = 0,
): number[] {
	if (
		depth > 5 ||
		found.length >= 12 ||
		value === null ||
		value === undefined
	) {
		return found;
	}
	if (Array.isArray(value)) {
		for (const item of value) extractExitCodes(item, found, depth + 1);
		return found;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		for (const key of ["exitCode", "exit_code"]) {
			const code = record[key];
			if (typeof code === "number" && Number.isFinite(code)) {
				found.push(code);
			}
		}
		for (const [key, nested] of Object.entries(record)) {
			if (key === "exitCode" || key === "exit_code") continue;
			extractExitCodes(nested, found, depth + 1);
		}
	}
	return found;
}

function truncateMiddle(
	text: string,
	maxChars: number,
): { text: string; truncated: boolean; originalLength: number } {
	const originalLength = text.length;
	if (originalLength <= maxChars) {
		return { text, truncated: false, originalLength };
	}
	const headLength = Math.min(800, Math.max(200, Math.floor(maxChars * 0.25)));
	const tailLength = Math.max(0, maxChars - headLength);
	const omitted = originalLength - headLength - tailLength;
	return {
		text: `${text.slice(0, headLength)}\n... [已截断 ${omitted} 字符] ...\n${text.slice(
			originalLength - tailLength,
		)}`,
		truncated: true,
		originalLength,
	};
}

function formatOutputValue(
	output: unknown,
	maxChars: number,
): {
	text: string;
	originalLength: number;
	truncated: boolean;
	exitCodes: number[];
} {
	const exitCodes = extractExitCodes(output);
	if (output === undefined || output === null) {
		return { text: "", originalLength: 0, truncated: false, exitCodes };
	}
	let raw: string;
	if (typeof output === "string") {
		raw = output;
	} else if (typeof output === "number" || typeof output === "boolean") {
		raw = String(output);
	} else {
		try {
			raw = JSON.stringify(output, null, 2) ?? String(output);
		} catch {
			raw = String(output);
		}
	}
	const cleaned = cleanText(raw);
	const truncated = truncateMiddle(cleaned, maxChars);
	return {
		text: truncated.text,
		originalLength: cleaned.length,
		truncated: truncated.truncated,
		exitCodes,
	};
}

function appendMarkdown(now: Date, markdown: string): ActivityLogWriteResult {
	const options = activeOptions;
	if (!options.enabled) return { ok: true, skipped: true };
	const dateStamp = localDateStamp(now);
	const filePath = path.join(options.dir, `${dateStamp}.md`);
	try {
		fs.mkdirSync(options.dir, { recursive: true });
		let needsHeader = true;
		try {
			needsHeader = fs.statSync(filePath).size === 0;
		} catch {
			needsHeader = true;
		}
		const header = needsHeader ? `# ${dateStamp} 审批与命令执行记录\n\n` : "";
		fs.appendFileSync(filePath, `${header}${markdown.trimEnd()}\n\n`, "utf8");
		return { ok: true, path: filePath };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[activity-log] failed to write ${filePath}: ${message}`);
		return { ok: false, path: filePath, error: message };
	}
}

function formatApprovalMarkdown(
	record: ApprovalActivityInput,
	when: Date,
): string {
	const lines: string[] = [];
	const title =
		record.status === "pending"
			? "⏳ 审批请求 · 等待人工审批"
			: `${record.approved ? "✅ 审批通过" : "⛔ 审批拒绝"}${
					record.resolution ? ` · ${record.resolution}` : ""
				}`;
	lines.push(`## ${localTimeStamp(when)} [审批] ${title}`);
	lines.push("");
	lines.push(
		`- 会话：${inlineCode(record.session.sessionId)}${
			record.session.title ? ` · ${record.session.title}` : ""
		}`,
	);
	if (record.session.workspaceRoot) {
		lines.push(`- 工作区：${inlineCode(record.session.workspaceRoot)}`);
	}
	if (
		record.session.cwd &&
		record.session.cwd !== record.session.workspaceRoot
	) {
		lines.push(`- 当前目录：${inlineCode(record.session.cwd)}`);
	}
	lines.push(
		`- 工具：${inlineCode(record.toolName)}${
			record.toolCallId ? `（调用 ${inlineCode(record.toolCallId)}）` : ""
		}`,
	);
	lines.push(`- 审批模式：${inlineCode(record.approvalMode)}`);
	const gatewayMode =
		record.gatewayMode ?? (record.gatewayEnabled ? "active" : "off");
	const shadow = record.shadow === true || gatewayMode === "shadow";
	const experimentGroup =
		record.experimentGroup ??
		(record.gatewayMode ? defaultExperimentGroup(gatewayMode) : undefined);
	if (shadow) {
		lines.push("- 网关：shadow（仅观察，不改变实际审批）");
	} else {
		lines.push(
			`- 网关：${
				record.gatewayEnabled
					? record.verdict
						? "已启用（网关已评估）"
						: "已启用（本次未评估，走旧版 approval-policy）"
					: "未启用（回退到旧版 approval-policy）"
			}`,
		);
	}
	if (
		record.gatewayMode ||
		record.experimentGroup ||
		record.configVersion !== undefined
	) {
		const parts = [
			`模式 ${inlineCode(gatewayMode)}`,
			experimentGroup ? `实验组 ${inlineCode(experimentGroup)}` : undefined,
			record.configVersion !== undefined
				? `配置版本 ${inlineCode(String(record.configVersion))}`
				: undefined,
		].filter(Boolean);
		lines.push(`- 网关模式：${parts.join("，")}`);
	}
	if (shadow) {
		lines.push("- 生效说明：shadow 反事实评估，不改变实际审批结果");
	}
	if (record.legacyDecision) {
		lines.push(
			`- 旧版策略判定：${inlineCode(record.legacyDecision)}${
				record.legacyReason ? `（${cleanText(record.legacyReason)}）` : ""
			}`,
		);
	}
	const verdict = record.verdict;
	if (verdict) {
		lines.push(`- 风险等级：${inlineCode(verdict.level)}`);
		lines.push(
			`- ${shadow ? "网关反事实决策（不生效）" : "网关决策"}：${inlineCode(
				verdict.decision,
			)}（来源 ${inlineCode(verdict.origin)}${
				verdict.ruleId ? `，规则 ${inlineCode(verdict.ruleId)}` : ""
			}）`,
		);
		if (verdict.categories.length > 0) {
			lines.push(
				`- 分类：${verdict.categories.map((entry) => inlineCode(entry)).join("、")}`,
			);
		}
		if (verdict.constraints.length > 0) {
			lines.push(
				`- 约束：${verdict.constraints
					.map(
						(constraint) =>
							`${inlineCode(constraint.kind)}: ${cleanText(constraint.detail)}`,
					)
					.join("；")}`,
			);
		}
		if (verdict.reasons.length > 0) {
			lines.push(
				`- 网关原因：${verdict.reasons.map((reason) => cleanText(reason)).join("；")}`,
			);
		}
		if (verdict.gray) lines.push("- 灰区：是");
		if (verdict.judge) {
			const judge = verdict.judge;
			const confidence =
				judge.confidence !== undefined
					? `（置信度 ${Math.round(judge.confidence * 100)}%）`
					: "";
			lines.push(
				`- Judge：${inlineCode(judge.stage)}${
					judge.decision ? ` → ${inlineCode(judge.decision)}` : ""
				}${confidence}${judge.reason ? `：${cleanText(judge.reason)}` : ""}${
					judge.error ? `；错误：${cleanText(judge.error)}` : ""
				}`,
			);
		}
		if (verdict.ticketId) {
			lines.push(`- 工单：${inlineCode(verdict.ticketId)}`);
		}
	}
	if (record.status === "pending") {
		lines.push("- 当前状态：等待人工审批");
	} else {
		const parts: string[] = [];
		if (record.finalDecision) {
			parts.push(`finalDecision=${inlineCode(record.finalDecision)}`);
		}
		if (record.resolution) {
			parts.push(`resolution=${inlineCode(record.resolution)}`);
		}
		if (record.resolvedBy) {
			parts.push(`resolvedBy=${inlineCode(record.resolvedBy)}`);
		}
		lines.push(
			`- 最终结果：${record.approved ? "通过" : "拒绝"}${
				parts.length > 0 ? `（${parts.join("，")}）` : ""
			}`,
		);
		if (record.waitMs !== undefined) {
			lines.push(`- 等待耗时：${record.waitMs} ms`);
		}
		if (record.reason) {
			lines.push(`- 决策说明：${cleanText(record.reason)}`);
		}
	}
	const commands = record.commands ?? [];
	if (commands.length > 0) {
		lines.push("- 命令：");
		for (const command of commands) {
			lines.push(`  - ${inlineCode(command)}`);
		}
	} else if (record.input !== undefined) {
		const summary = summarizeInput(record.input);
		if (summary) lines.push(`- 输入：${inlineCode(summary)}`);
	}
	return lines.join("\n");
}

export function logApprovalActivity(
	input: ApprovalActivityInput,
): ActivityLogWriteResult {
	const when = input.timestamp ?? activeOptions.now();
	return appendMarkdown(when, formatApprovalMarkdown(input, when));
}

export function logGatewayModeChange(
	input: GatewayModeChangeActivityInput,
): ActivityLogWriteResult {
	const when = input.timestamp ?? activeOptions.now();
	const group = input.experimentGroup ?? defaultExperimentGroup(input.mode);
	const lines = [
		`## ${localTimeStamp(when)} [网关切换] ${
			input.mode === "off"
				? "⏹ 已关闭"
				: input.mode === "shadow"
					? "👁 影子观察"
					: "▶ 已启用"
		}`,
		"",
		`- 模式：${inlineCode(input.previousMode)} → ${inlineCode(input.mode)}`,
		`- 实验组：${inlineCode(group)}`,
	];
	if (input.configVersion !== undefined) {
		lines.push(`- 配置版本：${inlineCode(String(input.configVersion))}`);
	}
	lines.push(`- 操作者：${inlineCode(input.updatedBy)}`);
	if (input.locked) lines.push("- 锁定：是");
	if (input.persistError) {
		lines.push(`- 持久化警告：${cleanText(input.persistError)}`);
	}
	return appendMarkdown(when, lines.join("\n"));
}

export function logCommandExecutionStart(
	input: CommandExecutionStartInput,
): ActivityLogWriteResult {
	const when = input.timestamp ?? activeOptions.now();
	const commands =
		input.commands && input.commands.length > 0
			? input.commands
			: commandStringsFromInput(input.input);
	const lines: string[] = [
		`## ${localTimeStamp(when)} [执行开始] ${inlineCode(
			input.toolName ?? "run_commands",
		)}`,
		"",
		`- 会话：${inlineCode(input.session.sessionId)}${
			input.session.title ? ` · ${input.session.title}` : ""
		}`,
	];
	if (input.session.workspaceRoot) {
		lines.push(`- 工作区：${inlineCode(input.session.workspaceRoot)}`);
	}
	if (input.session.cwd && input.session.cwd !== input.session.workspaceRoot) {
		lines.push(`- 当前目录：${inlineCode(input.session.cwd)}`);
	}
	if (input.toolCallId) {
		lines.push(`- 工具调用：${inlineCode(input.toolCallId)}`);
	}
	if (commands.length > 0) {
		lines.push("- 命令：");
		for (const command of commands) {
			lines.push(`  - ${inlineCode(command)}`);
		}
	} else if (input.input !== undefined) {
		const summary = summarizeInput(input.input);
		if (summary) lines.push(`- 输入：${inlineCode(summary)}`);
	}
	return appendMarkdown(when, lines.join("\n"));
}

export function logCommandExecutionEnd(
	input: CommandExecutionEndInput,
): ActivityLogWriteResult {
	const when = input.timestamp ?? activeOptions.now();
	const formatted = formatOutputValue(
		input.output,
		activeOptions.maxOutputChars,
	);
	const errorText = input.error ? cleanText(input.error) : undefined;
	const lines: string[] = [
		`## ${localTimeStamp(when)} [执行完成] ${
			input.status === "completed" ? "✅ 成功" : "❌ 失败"
		}`,
		"",
		`- 会话：${inlineCode(input.session.sessionId)}${
			input.session.title ? ` · ${input.session.title}` : ""
		}`,
	];
	if (input.session.workspaceRoot) {
		lines.push(`- 工作区：${inlineCode(input.session.workspaceRoot)}`);
	}
	if (input.session.cwd && input.session.cwd !== input.session.workspaceRoot) {
		lines.push(`- 当前目录：${inlineCode(input.session.cwd)}`);
	}
	if (input.toolName) {
		lines.push(`- 工具：${inlineCode(input.toolName)}`);
	}
	if (input.toolCallId) {
		lines.push(`- 工具调用：${inlineCode(input.toolCallId)}`);
	}
	lines.push(`- 执行状态：${inlineCode(input.status)}`);
	if (input.durationMs !== undefined) {
		lines.push(`- 耗时：${Math.round(input.durationMs)} ms`);
	}
	if (formatted.exitCodes.length > 0) {
		lines.push(`- 退出码：${formatted.exitCodes.join("、")}`);
	}
	if (errorText) {
		lines.push(`- 错误：${errorText}`);
	}
	if (formatted.text) {
		const label = formatted.truncated
			? `- 输出（原始 ${formatted.originalLength} 字符，已截断）：`
			: `- 输出（${formatted.originalLength} 字符）：`;
		lines.push(label);
		lines.push("");
		lines.push(fencedBlock(formatted.text, "text"));
	}
	return appendMarkdown(when, lines.join("\n"));
}
