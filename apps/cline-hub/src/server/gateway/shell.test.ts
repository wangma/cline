import { describe, expect, it } from "vitest";
import { analyzeArgvCommand, analyzeShell } from "./shell";

describe("analyzeShell", () => {
	it("parses a simple command into a segment", () => {
		const analysis = analyzeShell("ls -la /tmp");
		expect(analysis.parseErrors).toEqual([]);
		expect(analysis.segments).toHaveLength(1);
		expect(analysis.segments[0]?.executable).toBe("ls");
		expect(analysis.segments[0]?.args).toEqual(["-la", "/tmp"]);
		expect(analysis.hasPipe).toBe(false);
		expect(analysis.hasChain).toBe(false);
	});

	it("splits chained and piped commands", () => {
		const chained = analyzeShell("git status && npm test");
		expect(chained.hasChain).toBe(true);
		expect(chained.segments.map((segment) => segment.executable)).toEqual([
			"git",
			"npm",
		]);

		const piped = analyzeShell("cat package.json | grep name");
		expect(piped.hasPipe).toBe(true);
		expect(piped.segments).toHaveLength(2);
	});

	it("detects elevation, env assignments, and wrappers", () => {
		const analysis = analyzeShell("FOO=1 sudo rm -rf build");
		expect(analysis.segments).toHaveLength(1);
		expect(analysis.segments[0]?.elevated).toBe(true);
		expect(analysis.segments[0]?.envAssignments).toContain("FOO=1");
		expect(analysis.segments[0]?.executable).toBe("rm");
	});

	it("tracks redirections and writes", () => {
		const analysis = analyzeShell("echo hello > out.txt");
		expect(analysis.writesFiles).toBe(true);
		expect(analysis.segments[0]?.redirections[0]).toMatchObject({
			op: ">",
			target: "out.txt",
			writes: true,
		});
	});

	it("marks command substitution and subshells as complex", () => {
		const analysis = analyzeShell("echo $(whoami)");
		expect(analysis.hasCommandSubstitution).toBe(true);
		expect(analysis.complex).toBe(true);
	});

	it("records parse errors for unterminated quotes", () => {
		const analysis = analyzeShell("echo 'unterminated");
		expect(analysis.parseErrors.length).toBeGreaterThan(0);
		expect(analysis.complex).toBe(true);
	});

	it("analyzes argv commands without shell parsing", () => {
		const analysis = analyzeArgvCommand("git", ["status", "--short"]);
		expect(analysis.segments).toHaveLength(1);
		expect(analysis.segments[0]?.args).toEqual(["status", "--short"]);
		expect(analysis.parseErrors).toEqual([]);
	});
});
