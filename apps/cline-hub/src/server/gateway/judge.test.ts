import { describe, expect, it } from "vitest";
import { defaultJudgeConfig } from "./config";
import { type JudgeRequest, runJudge } from "./judge";

const request: JudgeRequest = {
	commands: ["npm run build"],
	level: "L2",
	reasons: ["gray-zone command"],
	categories: ["build"],
	workspaceRoot: "/workspace/project",
	cwd: "/workspace/project",
	toolName: "run_commands",
	approvalMode: "safe-commands",
};

function jsonResponse(content: string, status = 200): Response {
	return new Response(
		JSON.stringify({ choices: [{ message: { content } }] }),
		{
			status,
			headers: { "content-type": "application/json" },
		},
	);
}

function judgeConfig(overrides: Partial<ReturnType<typeof defaultJudgeConfig>> = {}) {
	return {
		...defaultJudgeConfig(),
		stage: "assist" as const,
		baseUrl: "http://127.0.0.1:11434/v1",
		model: "local-judge",
		...overrides,
	};
}

describe("runJudge", () => {
	it("skips the network call when stage is off", async () => {
		let called = false;
		const outcome = await runJudge(judgeConfig({ stage: "off" }), request, {
			fetchImpl: (async () => {
				called = true;
				return jsonResponse("{}");
			}) as unknown as typeof fetch,
		});
		expect(called).toBe(false);
		expect(outcome).toMatchObject({ stage: "off", called: false });
	});

	it("maps spec vocabulary decisions and fields", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () =>
				jsonResponse(
					JSON.stringify({
						in_task_scope: true,
						policy_violations: [],
						decision: "auto_approve",
						risk_level: "L1",
						confidence: 0.8,
						reasons: ["builds the workspace", "reversible"],
						required_checks: ["run tests after build"],
						rollback_advice: "restore dist/ from git",
					}),
				)) as unknown as typeof fetch,
		});
		expect(outcome).toMatchObject({
			stage: "assist",
			called: true,
			model: "local-judge",
			decision: "allow",
			riskLevel: "L1",
			confidence: 0.8,
		});
		expect(outcome.reason).toContain("builds the workspace");
		expect(outcome.rollback).toBe("restore dist/ from git");
		expect(outcome.constraints).toEqual(["run tests after build"]);
	});

	it("forces deny when policy violations are reported", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () =>
				jsonResponse(
					JSON.stringify({
						decision: "auto_approve",
						policy_violations: ["publishes artifacts"],
						reasons: ["looks routine"],
					}),
				)) as unknown as typeof fetch,
		});
		expect(outcome.decision).toBe("deny");
	});

	it("forces ask_human when the command is out of task scope", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () =>
				jsonResponse(
					JSON.stringify({ in_task_scope: false, decision: "auto_approve" }),
				)) as unknown as typeof fetch,
		});
		expect(outcome.decision).toBe("ask_human");
	});

	it("accepts fenced JSON responses and legacy field names", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () =>
				jsonResponse(
					'```json\n{"decision":"escalate","reason":"needs review","constraints":["keep backups"]}\n```',
				)) as unknown as typeof fetch,
		});
		expect(outcome.decision).toBe("ask_human");
		expect(outcome.reason).toBe("needs review");
		expect(outcome.constraints).toEqual(["keep backups"]);
	});

	it("reports an error outcome for HTTP failures", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () =>
				new Response("boom", { status: 500 })) as unknown as typeof fetch,
		});
		expect(outcome.called).toBe(true);
		expect(outcome.error).toContain("HTTP 500");
		expect(outcome.decision).toBeUndefined();
	});

	it("reports an error outcome for unparseable responses", async () => {
		const outcome = await runJudge(judgeConfig(), request, {
			fetchImpl: (async () => jsonResponse("not json")) as unknown as typeof fetch,
		});
		expect(outcome.error).toBeTruthy();
		expect(outcome.decision).toBeUndefined();
	});

	it("passes the api key from the configured env var", async () => {
		let authHeader: string | undefined;
		await runJudge(judgeConfig({ apiKeyEnv: "JUDGE_KEY" }), request, {
			env: { JUDGE_KEY: "secret-key" },
			fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				authHeader = headers.get("authorization") ?? undefined;
				return jsonResponse(JSON.stringify({ decision: "escalate" }));
			}) as unknown as typeof fetch,
		});
		expect(authHeader).toBe("Bearer secret-key");
	});
});
