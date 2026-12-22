import { describe, expect, it } from "vitest";
import type { BrowserPeer } from "./types";
import { trackSession } from "./session-mapping";
import { createSession, setSessionMode } from "./sessions";
import { HubContext } from "./state";

function makePeer(): BrowserPeer {
	return {
		socket: { send() {} },
		displayName: "test-peer",
		sending: false,
	} as unknown as BrowserPeer;
}

function makeContext() {
	const ctx = new HubContext();
	ctx.lastSessionContext = {
		workspaceRoot: "/workspace",
		cwd: "/workspace",
		providerId: "provider",
		modelId: "model",
	};
	const calls: { start?: unknown; send?: unknown } = {};
	(ctx as unknown as { cline: unknown }).cline = {
		async start(input: unknown) {
			calls.start = input;
			return { sessionId: "s-new" };
		},
		async send(input: unknown) {
			calls.send = input;
		},
	};
	return { ctx, calls };
}

describe("createSession approval mode", () => {
	it("persists approvalMode and keeps SDK autoApprove off", async () => {
		const { ctx, calls } = makeContext();
		await createSession(ctx, makePeer(), "检查项目", {
			approvalMode: "safe-commands",
			autoApproveTools: false,
		});
		const input = calls.start as {
			sessionMetadata?: Record<string, unknown>;
			toolPolicies?: Record<string, { autoApprove?: boolean }>;
		};
		expect(input.sessionMetadata?.approvalMode).toBe("safe-commands");
		expect(input.sessionMetadata?.autoApproveTools).toBe(false);
		expect(input.toolPolicies).toEqual({ "*": { autoApprove: false } });
		expect(ctx.sessions.get("s-new")?.approvalMode).toBe("safe-commands");
	});

	it("forces manual mode to keep the SDK approval callback enabled", async () => {
		const { ctx, calls } = makeContext();
		await createSession(ctx, makePeer(), "检查项目", {
			approvalMode: "manual",
			autoApproveTools: true,
		});
		const input = calls.start as {
			sessionMetadata?: Record<string, unknown>;
			toolPolicies?: Record<string, { autoApprove?: boolean }>;
		};
		expect(input.sessionMetadata?.approvalMode).toBe("manual");
		expect(input.sessionMetadata?.autoApproveTools).toBe(false);
		expect(input.toolPolicies).toEqual({ "*": { autoApprove: false } });
		expect(ctx.sessions.get("s-new")?.approvalMode).toBe("manual");
	});

	it("keeps the legacy autoApproveTools path unchanged when no mode is sent", async () => {
		const { ctx, calls } = makeContext();
		await createSession(ctx, makePeer(), "检查项目", {
			autoApproveTools: true,
		});
		const input = calls.start as {
			sessionMetadata?: Record<string, unknown>;
			toolPolicies?: Record<string, { autoApprove?: boolean }>;
		};
		expect(input.sessionMetadata?.approvalMode).toBeUndefined();
		expect(input.sessionMetadata?.autoApproveTools).toBe(true);
		expect(input.toolPolicies).toEqual({ "*": { autoApprove: true } });
		expect(ctx.sessions.get("s-new")?.approvalMode).toBeUndefined();

		await createSession(ctx, makePeer(), "检查项目", {
			autoApproveTools: false,
		});
		const second = calls.start as {
			toolPolicies?: Record<string, { autoApprove?: boolean }>;
		};
		expect(second.toolPolicies).toEqual({ "*": { autoApprove: false } });
		expect(ctx.sessions.get("s-new")?.approvalMode).toBe("manual");
	});

	it("rejects an invalid approvalMode before starting a session", async () => {
		const { ctx, calls } = makeContext();
		await expect(
			createSession(ctx, makePeer(), "检查项目", {
				approvalMode: "yolo" as never,
			}),
		).rejects.toThrow("Invalid approval mode");
		expect(calls.start).toBeUndefined();
	});

	it("tracks approvalMode from persisted session metadata", () => {
		const tracked = trackSession({
			sessionId: "s1",
			status: "running",
			metadata: { approvalMode: "all-except-risky" },
		});
		expect(tracked?.approvalMode).toBe("all-except-risky");
		const invalid = trackSession({
			sessionId: "s2",
			metadata: { approvalMode: "unknown" },
		});
		expect(invalid?.approvalMode).toBeUndefined();
	});
});

describe("setSessionMode (in-chat plan/act switch)", () => {
	function makeModeContext(
		session: Record<string, unknown>,
		messages: unknown[] = [],
	) {
		const ctx = new HubContext();
		const state = { status: String(session.status ?? "idle") };
		const calls: { start?: unknown; aborts: string[]; sync: number } = {
			aborts: [],
			sync: 0,
		};
		(ctx as unknown as { cline: unknown }).cline = {
			async get() {
				return { ...session, status: state.status };
			},
			async abort(sessionId: string) {
				calls.aborts.push(sessionId);
				state.status = "idle";
			},
			async readLiveMessages() {
				return messages;
			},
			async readMessages() {
				return messages;
			},
			async start(input: unknown) {
				calls.start = input;
				const config = (input as { config?: { sessionId?: string } }).config;
				return { sessionId: config?.sessionId ?? "s-new" };
			},
		};
		const sent: Array<Record<string, unknown>> = [];
		const peer = {
			socket: {
				send(data: string) {
					sent.push(JSON.parse(data) as Record<string, unknown>);
				},
			},
			displayName: "test-peer",
			sending: false,
		} as unknown as BrowserPeer;
		return { ctx, peer, calls, sent };
	}

	const planSession = {
		sessionId: "s-mode",
		status: "idle",
		provider: "provider",
		model: "model",
		workspaceRoot: "/workspace",
		cwd: "/workspace",
		metadata: { mode: "plan", approvalMode: "safe-commands" },
	};

	it("rebuilds the runtime with the same session id and the new mode", async () => {
		const messages = [{ role: "user", content: "继续" }];
		const { ctx, peer, calls, sent } = makeModeContext(planSession, messages);
		ctx.sessions.set("s-mode", trackSession(planSession)!);
		await setSessionMode(ctx, peer, "s-mode", "act", async () => {
			calls.sync += 1;
		});
		const input = calls.start as {
			config: { sessionId?: string; mode?: string };
			sessionMetadata?: Record<string, unknown>;
			initialMessages?: unknown[];
			toolPolicies?: Record<string, { autoApprove?: boolean }>;
		};
		expect(input.config.sessionId).toBe("s-mode");
		expect(input.config.mode).toBe("act");
		expect(input.sessionMetadata?.mode).toBe("act");
		expect(input.sessionMetadata?.approvalMode).toBe("safe-commands");
		expect(input.initialMessages).toHaveLength(1);
		expect(input.toolPolicies).toEqual({ "*": { autoApprove: false } });
		expect(calls.aborts).toEqual([]);
		expect(calls.sync).toBe(1);
		expect(ctx.sessions.get("s-mode")?.mode).toBe("act");
		expect(
			sent.some(
				(frame) =>
					frame.type === "session_mode_changed" &&
					frame.sessionId === "s-mode" &&
					frame.mode === "act",
			),
		).toBe(true);
	});

	it("aborts a running turn and rejects pending approvals first", async () => {
		const { ctx, peer, calls } = makeModeContext({
			...planSession,
			status: "running",
		});
		let resolved: { approved: boolean } | undefined;
		const timeout = setTimeout(() => undefined, 10_000);
		ctx.pendingToolApprovals.set("approval-1", {
			sessionId: "s-mode",
			resolve: (result) => {
				resolved = result;
			},
			timeout,
			createdAt: Date.now(),
		});
		await setSessionMode(ctx, peer, "s-mode", "act", async () => undefined);
		clearTimeout(timeout);
		expect(calls.aborts).toEqual(["s-mode"]);
		expect(resolved?.approved).toBe(false);
		expect(calls.start).toBeDefined();
	});

	it("does not rebuild when the session already has the requested mode", async () => {
		const { ctx, peer, calls, sent } = makeModeContext(planSession);
		await setSessionMode(ctx, peer, "s-mode", "plan", async () => {
			calls.sync += 1;
		});
		expect(calls.start).toBeUndefined();
		expect(calls.aborts).toEqual([]);
		expect(calls.sync).toBe(0);
		expect(
			sent.some(
				(frame) =>
					frame.type === "session_mode_changed" && frame.mode === "plan",
			),
		).toBe(true);
	});

	it("rejects an invalid mode without starting a session", async () => {
		const { ctx, peer, calls } = makeModeContext(planSession);
		await expect(
			setSessionMode(ctx, peer, "s-mode", "yolo", async () => undefined),
		).rejects.toThrow("Invalid session mode");
		expect(calls.start).toBeUndefined();
	});

	it("tracks the session mode from persisted metadata", () => {
		expect(trackSession({ sessionId: "s-plan", metadata: { mode: "plan" } })?.mode).toBe(
			"plan",
		);
		expect(trackSession({ sessionId: "s-act", metadata: {} })?.mode).toBe("act");
	});
});
