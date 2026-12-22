import { describe, expect, it } from "vitest";
import {
	classifyCommand,
	extractHost,
	isHostAllowed,
	mergeClassifications,
} from "./classify";
import type { GatewayContext } from "./types";

const ctx: GatewayContext = {
	platform: "linux",
	sessionId: "s1",
	workspaceRoot: "/workspace/project",
	cwd: "/workspace/project",
	homeDir: "/home/dev",
};

describe("classifyCommand", () => {
	it("classifies read-only commands at low risk", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "ls -la" },
			ctx,
		);
		expect(["L0", "L1"]).toContain(result.classification.level);
		expect(result.classification.requiresHuman).toBe(false);
		expect(result.classification.forbidden).toBe(false);
	});

	it("flags sudo as elevated and requires a human", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "sudo apt-get update" },
			ctx,
		);
		expect(result.classification.elevated).toBe(true);
		expect(result.classification.requiresHuman).toBe(true);
		expect(["L3", "L4"]).toContain(result.classification.level);
	});

	it("marks destructive root deletion as forbidden or requiring a human", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "rm -rf /" },
			ctx,
		);
		expect(result.classification.requiresHuman).toBe(true);
		expect(result.classification.forbidden || result.classification.level === "L4").toBe(
			true,
		);
		expect(result.classification.rollback.length).toBeGreaterThan(0);
	});

	it("marks fork bombs as L4 forbidden", () => {
		const result = classifyCommand(
			{ kind: "shell", command: ":(){ :|:& };:" },
			ctx,
		);
		expect(result.classification.level).toBe("L4");
		expect(result.classification.forbidden).toBe(true);
	});

	it("treats opaque shell syntax as gray zone", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "echo $(cat /etc/hostname)" },
			ctx,
		);
		expect(result.classification.gray).toBe(true);
		expect(result.classification.categories).toContain("complex-shell");
	});

	it("detects secret access as a constraint", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "cat ~/.ssh/id_rsa" },
			ctx,
		);
		expect(result.classification.categories).toContain("secret-access");
		expect(
			result.classification.constraints.some((c) => c.kind === "no_secrets"),
		).toBe(true);
	});

	it("classifies read-only git subcommands as low risk", () => {
		for (const command of ["git status", "git log --oneline -5", "git diff"]) {
			const result = classifyCommand({ kind: "shell", command }, ctx);
			expect(result.classification.level).toBe("L1");
			expect(result.classification.gray).toBe(false);
			expect(result.classification.requiresHuman).toBe(false);
		}
	});

	it("keeps irreversible external side effects at L3", () => {
		for (const command of [
			"git push origin main",
			"npm publish",
			"curl -X POST https://api.example.com/upload",
		]) {
			const result = classifyCommand({ kind: "shell", command }, ctx);
			expect(result.classification.level).toBe("L3");
			expect(result.classification.requiresHuman).toBe(true);
		}
	});

	it("returns per-segment classifications", () => {
		const result = classifyCommand(
			{ kind: "shell", command: "git status && sudo whoami" },
			ctx,
		);
		expect(result.segmentClassifications).toHaveLength(2);
		expect(result.classification.requiresHuman).toBe(true);
	});

	it("supports argv commands", () => {
		const result = classifyCommand(
			{ kind: "argv", command: "git", args: ["status"] },
			ctx,
		);
		expect(["L0", "L1", "L2"]).toContain(result.classification.level);
		expect(result.classification.requiresHuman).toBe(false);
		expect(result.classification.forbidden).toBe(false);
	});
});

describe("mergeClassifications", () => {
	it("keeps the highest risk and unions reasons", () => {
		const low = classifyCommand({ kind: "shell", command: "ls" }, ctx)
			.classification;
		const high = classifyCommand(
			{ kind: "shell", command: "sudo rm -rf /" },
			ctx,
		).classification;
		const merged = mergeClassifications([low, high]);
		expect(merged.level).toBe(high.level);
		expect(merged.requiresHuman).toBe(true);
		expect(merged.reasons.length).toBeGreaterThanOrEqual(high.reasons.length);
	});
});

describe("host helpers", () => {
	it("extracts hosts from urls and allows configured suffixes", () => {
		expect(extractHost("https://api.github.com/repos")).toBe("api.github.com");
		expect(isHostAllowed("api.github.com", ["github.com", "*.github.com"])).toBe(
			true,
		);
		expect(isHostAllowed("evil.example.com", ["github.com"])).toBe(false);
	});
});
