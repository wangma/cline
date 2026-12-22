import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreSessionEvent } from "@cline/core";
import type { HubContext } from "./state";

// agent-events.ts only needs these siblings at runtime; mocking them keeps the
// test from loading @cline/core (state-payloads imports it at module scope),
// whose transitive provider deps do not survive vitest's module interop.
vi.mock("./approvals", () => ({ rejectPendingApprovalsForSession: vi.fn() }));
vi.mock("./state-payloads", () => ({ broadcastHubState: vi.fn() }));

import { configureActivityLog, resetActivityLog } from "./activity-log";
import { handleSessionEvent } from "./agent-events";

const tempDirs: string[] = [];

afterEach(() => {
	resetActivityLog();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function makeContextWithPeer(sessionId: string): {
	ctx: HubContext;
	sent: unknown[];
} {
	const sent: unknown[] = [];
	const ctx = {
		peers: new Set([{ selectedSessionId: sessionId }]),
		sessions: new Map(),
		send: (_peer: unknown, payload: unknown) => sent.push(payload),
		sendToSelectedPeers(id: string, payload: unknown) {
			if (id === sessionId) sent.push(payload);
		},
	} as unknown as HubContext;
	return { ctx, sent };
}

function agentErrorEvent(
	sessionId: string,
	recoverable: boolean,
): CoreSessionEvent {
	return {
		type: "agent_event",
		payload: {
			sessionId,
			event: {
				type: "error",
				error: new Error(
					"1 tool call(s) failed: [run_commands] Command not executed",
				),
				recoverable,
				iteration: 1,
			},
		},
	};
}

describe("handleSessionEvent — agent error events", () => {
	it("forwards recoverable errors flagged as in-run notices, not turn outcomes", () => {
		const { ctx, sent } = makeContextWithPeer("session-1");

		handleSessionEvent(ctx, agentErrorEvent("session-1", true));

		expect(sent).toEqual([
			{
				type: "error",
				text: "1 tool call(s) failed: [run_commands] Command not executed",
				recoverable: true,
			},
		]);
	});

	it("forwards non-recoverable errors unflagged", () => {
		const { ctx, sent } = makeContextWithPeer("session-1");

		handleSessionEvent(ctx, agentErrorEvent("session-1", false));

		expect(sent).toEqual([
			{
				type: "error",
				text: "1 tool call(s) failed: [run_commands] Command not executed",
				recoverable: false,
			},
		]);
	});
});

describe("handleSessionEvent — command execution activity log", () => {
	it("logs run_commands start and completion events in real time", () => {
		const dir = fs.mkdtempSync(
			path.join(os.tmpdir(), "agent-events-activity-"),
		);
		tempDirs.push(dir);
		configureActivityLog({
			enabled: true,
			dir,
			now: () => new Date(2026, 11, 22, 14, 32, 5),
		});
		const { ctx } = makeContextWithPeer("session-1");

		handleSessionEvent(ctx, {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_start",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "call-1",
					input: { commands: ["cmake --build build -j4"] },
				},
			},
		});
		const logPath = path.join(dir, "2026-12-22.md");
		expect(fs.readFileSync(logPath, "utf8")).toContain(
			"[执行开始] `run_commands`",
		);

		handleSessionEvent(ctx, {
			type: "agent_event",
			payload: {
				sessionId: "session-1",
				event: {
					type: "content_end",
					contentType: "tool",
					toolName: "run_commands",
					toolCallId: "call-1",
					output: { exitCode: 0, stdout: "built ok" },
					durationMs: 1234,
				},
			},
		});
		const text = fs.readFileSync(logPath, "utf8");
		expect(text).toContain("`cmake --build build -j4`");
		expect(text).toContain("[执行完成] ✅ 成功");
		expect(text).toContain("退出码：0");
		expect(text).toContain("耗时：1234 ms");
		expect(text).toContain("built ok");
	});
});
