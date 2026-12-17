import { describe, expect, it } from "vitest";
import type { BrowserPeer } from "./types";
import { trackSession } from "./session-mapping";
import { createSession } from "./sessions";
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
