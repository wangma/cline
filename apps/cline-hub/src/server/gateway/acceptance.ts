import { spawn } from "node:child_process";
import process from "node:process";
import type {
	AcceptanceCheck,
	AcceptanceCheckResult,
	AcceptanceResult,
} from "./types";

const MAX_OUTPUT_CHARS = 2_000;
const DEFAULT_TIMEOUT_MS = 120_000;

function appendCapped(current: string, chunk: string): string {
	if (current.length >= MAX_OUTPUT_CHARS) return current;
	return `${current}${chunk}`.slice(0, MAX_OUTPUT_CHARS);
}

/**
 * Runs one operator-configured acceptance command inside the workspace. This is
 * only ever invoked with checks from the gateway config file, never with
 * arbitrary agent-provided commands.
 */
export function runAcceptanceCheck(
	check: AcceptanceCheck,
	options: { workspaceRoot: string; defaultTimeoutMs?: number },
): Promise<AcceptanceCheckResult> {
	const startedAt = Date.now();
	const command = check.command.trim();
	if (!command) {
		return Promise.resolve({
			id: check.id,
			label: check.label,
			command,
			ok: false,
			durationMs: 0,
			error: "empty acceptance command",
			skipped: true,
		});
	}
	const timeoutMs = Math.max(
		1_000,
		check.timeoutMs ?? options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
	);
	return new Promise((resolve) => {
		const isWindows = process.platform === "win32";
		const executable = isWindows ? "cmd" : "/bin/sh";
		const args = isWindows
			? ["/d", "/s", "/c", command]
			: ["-c", command];
		let output = "";
		let settled = false;
		const child = spawn(executable, args, {
			cwd: options.workspaceRoot,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			env: process.env,
		});
		const finish = (
			result: Omit<AcceptanceCheckResult, "id" | "label" | "command" | "durationMs">,
		) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				id: check.id,
				label: check.label,
				command,
				durationMs: Date.now() - startedAt,
				...(output ? { output } : {}),
				...result,
			});
		};
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish({
				ok: false,
				error: `acceptance check timed out after ${timeoutMs}ms`,
			});
		}, timeoutMs);
		child.stdout?.on("data", (data: Buffer) => {
			output = appendCapped(output, String(data));
		});
		child.stderr?.on("data", (data: Buffer) => {
			output = appendCapped(output, String(data));
		});
		child.on("error", (error) => {
			finish({ ok: false, error: error.message });
		});
		child.on("close", (code) => {
			finish({
				ok: code === 0,
				exitCode: code ?? undefined,
				...(code === 0 ? {} : { error: `exited with code ${code}` }),
			});
		});
	});
}

export async function runAcceptanceChecks(
	checks: AcceptanceCheck[],
	options: { workspaceRoot: string; defaultTimeoutMs?: number; now?: () => Date },
): Promise<AcceptanceResult> {
	const ranAt = (options.now?.() ?? new Date()).toISOString();
	if (checks.length === 0) {
		return {
			ok: true,
			ranAt,
			checks: [],
			reason: "no acceptance checks configured",
		};
	}
	const results: AcceptanceCheckResult[] = [];
	for (const check of checks) {
		results.push(await runAcceptanceCheck(check, options));
	}
	const failed = checks.filter((check, index) => {
		if (check.required === false) return false;
		return !results[index]?.ok;
	});
	return {
		ok: failed.length === 0,
		ranAt,
		checks: results,
		...(failed.length > 0
			? {
					reason: `failed required acceptance checks: ${failed
						.map((check) => check.id)
						.join(", ")}`,
				}
			: {}),
	};
}
