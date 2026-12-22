import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	configureActivityLog,
	localDateStamp,
	logApprovalActivity,
	logCommandExecutionEnd,
	logCommandExecutionStart,
	logGatewayModeChange,
	resetActivityLog,
	resolveActivityLogDir,
	resolveActivityLogPath,
} from "./activity-log";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-log-"));
	tempDirs.push(dir);
	return dir;
}

const fixedNow = () => new Date(2026, 11, 22, 14, 32, 5);

afterEach(() => {
	resetActivityLog();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("activity log paths and configuration", () => {
	it("defaults to ~/GithubProject/<YYYY-MM-DD>.md and honors env overrides", () => {
		expect(resolveActivityLogDir({})).toBe(
			path.join(os.homedir(), "GithubProject"),
		);
		expect(
			resolveActivityLogDir({ CLINE_HUB_ACTIVITY_LOG_DIR: "/custom/logs" }),
		).toBe("/custom/logs");
		expect(localDateStamp(fixedNow())).toBe("2026-12-22");
		expect(resolveActivityLogPath(fixedNow(), { dir: "/tmp/logs" })).toBe(
			path.join("/tmp/logs", "2026-12-22.md"),
		);
	});

	it("is disabled until configured and can be disabled via env", () => {
		const dir = tempDir();
		const skipped = logApprovalActivity({
			session: { sessionId: "s1" },
			toolName: "run_commands",
			approvalMode: "manual",
			gatewayEnabled: false,
			status: "pending",
		});
		expect(skipped).toMatchObject({ ok: true, skipped: true });
		expect(fs.readdirSync(dir)).toEqual([]);

		configureActivityLog({
			env: { CLINE_HUB_ACTIVITY_LOG: "0", CLINE_HUB_ACTIVITY_LOG_DIR: dir },
			now: fixedNow,
		});
		const disabled = logApprovalActivity({
			session: { sessionId: "s1" },
			toolName: "run_commands",
			approvalMode: "manual",
			gatewayEnabled: false,
			status: "pending",
		});
		expect(disabled.skipped).toBe(true);
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});

describe("activity log markdown output", () => {
	it("writes gateway and command entries to the daily file in real time", () => {
		const dir = tempDir();
		configureActivityLog({
			env: { CLINE_HUB_ACTIVITY_LOG_DIR: dir },
			now: fixedNow,
		});
		const session = {
			sessionId: "session-1",
			title: "OpenCV build",
			workspaceRoot: "/home/orangepi/GithubProject/opencv-build",
			cwd: "/home/orangepi/GithubProject/opencv-build",
		};

		logApprovalActivity({
			session,
			toolName: "run_commands",
			toolCallId: "call-1",
			approvalMode: "all-except-risky",
			gatewayEnabled: true,
			status: "pending",
			verdict: {
				decision: "ask_human",
				level: "L2",
				reasons: ["gray-zone command requires human approval"],
				constraints: [
					{ kind: "workspace_only", detail: "stay inside workspace" },
				],
				rollback: "",
				categories: ["gray"],
				origin: "mode",
				gray: { reason: "gray-zone command" },
			},
			commands: ["echo $(whoami)"],
		});

		const logPath = path.join(dir, "2026-12-22.md");
		const afterRequest = fs.readFileSync(logPath, "utf8");
		expect(afterRequest).toContain("# 2026-12-22 审批与命令执行记录");
		expect(afterRequest).toContain("[审批] ⏳ 审批请求 · 等待人工审批");
		expect(afterRequest).toContain("OpenCV build");
		expect(afterRequest).toContain("风险等级：`L2`");
		expect(afterRequest).toContain("网关：已启用");

		logApprovalActivity({
			session,
			toolName: "run_commands",
			toolCallId: "call-1",
			approvalMode: "all-except-risky",
			gatewayEnabled: true,
			status: "decided",
			approved: true,
			finalDecision: "allow",
			resolution: "human_approved",
			resolvedBy: "peer",
			waitMs: 4200,
			reason: "Approved in Cline Hub.",
			commands: ["echo $(whoami)"],
		});
		logCommandExecutionStart({
			session,
			toolName: "run_commands",
			toolCallId: "call-1",
			input: { commands: ["echo $(whoami)"] },
		});
		logCommandExecutionEnd({
			session,
			toolName: "run_commands",
			toolCallId: "call-1",
			status: "completed",
			output: { exitCode: 0, stdout: "orangepi\n" },
			durationMs: 12,
		});

		const full = fs.readFileSync(logPath, "utf8");
		expect(full).toContain("[审批] ✅ 审批通过 · human_approved");
		expect(full).toContain("最终结果：通过");
		expect(full).toContain("等待耗时：4200 ms");
		expect(full).toContain("[执行开始] `run_commands`");
		expect(full).toContain("[执行完成] ✅ 成功");
		expect(full).toContain("退出码：0");
		expect(full).toContain("orangepi");
		expect(full).toContain("耗时：12 ms");
		expect(full.split("# 2026-12-22").length).toBe(2);
	});

	it("marks legacy fallback approvals and redacts secrets from commands and output", () => {
		const dir = tempDir();
		configureActivityLog({
			env: { CLINE_HUB_ACTIVITY_LOG_DIR: dir },
			now: fixedNow,
		});
		logApprovalActivity({
			session: { sessionId: "s2" },
			toolName: "run_commands",
			approvalMode: "all-except-risky",
			gatewayEnabled: false,
			status: "decided",
			approved: true,
			finalDecision: "allow",
			resolution: "auto_allow",
			resolvedBy: "hub",
			reason: "no dangerous command detected (all-except-risky)",
			commands: ["mysql --password supersecret"],
		});
		logCommandExecutionEnd({
			session: { sessionId: "s2" },
			toolName: "run_commands",
			toolCallId: "call-2",
			status: "failed",
			output: "token=ghp_" + "a".repeat(30),
			error: "password=hunter2 failed",
			durationMs: 7,
		});

		const text = fs.readFileSync(path.join(dir, "2026-12-22.md"), "utf8");
		expect(text).toContain("网关：未启用（回退到旧版 approval-policy）");
		expect(text).toContain(
			"决策说明：no dangerous command detected (all-except-risky)",
		);
		expect(text).not.toContain("supersecret");
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("ghp_");
		expect(text).toContain("[REDACTED]");
	});

	it("records mode changes with experiment group and persistence warnings", () => {
		const dir = tempDir();
		configureActivityLog({
			env: { CLINE_HUB_ACTIVITY_LOG_DIR: dir },
			now: fixedNow,
		});
		logGatewayModeChange({
			previousMode: "active",
			mode: "off",
			experimentGroup: "control-a",
			configVersion: 3,
			updatedBy: "mobile",
			persistError: "disk full",
		});
		const text = fs.readFileSync(path.join(dir, "2026-12-22.md"), "utf8");
		expect(text).toContain("[网关切换] ⏹ 已关闭");
		expect(text).toContain("模式：`active` → `off`");
		expect(text).toContain("实验组：`control-a`");
		expect(text).toContain("配置版本：`3`");
		expect(text).toContain("操作者：`mobile`");
		expect(text).toContain("持久化警告：disk full");
	});

	it("truncates oversized command output but keeps head and tail", () => {
		const dir = tempDir();
		configureActivityLog({
			env: { CLINE_HUB_ACTIVITY_LOG_DIR: dir },
			now: fixedNow,
			maxOutputChars: 300,
		});
		const output = `BEGIN-${"x".repeat(2000)}-END`;
		logCommandExecutionEnd({
			session: { sessionId: "s3" },
			toolName: "run_commands",
			toolCallId: "call-3",
			status: "completed",
			output,
		});
		const text = fs.readFileSync(path.join(dir, "2026-12-22.md"), "utf8");
		expect(text).toContain("已截断");
		expect(text).toContain("BEGIN-");
		expect(text).toContain("-END");
		expect(text.length).toBeLessThan(2000);
	});
});
