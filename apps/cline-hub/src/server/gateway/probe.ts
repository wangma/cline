import fs from "node:fs";
import os from "node:os";
import type { EnvironmentProbeResult } from "./types";

export interface EnvironmentProbeOptions {
	/** Path whose filesystem is inspected (defaults to the current directory). */
	targetPath?: string;
	minDiskFreePercent?: number;
	minMemoryFreePercent?: number;
	now?: () => Date;
}

function percentFree(free: number, total: number): number | undefined {
	if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) {
		return undefined;
	}
	return Math.round((free / total) * 1000) / 10;
}

/**
 * Probes disk and memory headroom. The gateway guard refuses to auto-approve
 * commands while the host is below the configured minimums, and treats a
 * failed probe as "not ok" (fail closed).
 */
export function probeEnvironment(
	options: EnvironmentProbeOptions = {},
): EnvironmentProbeResult {
	const timestamp = (options.now?.() ?? new Date()).toISOString();
	const targetPath = options.targetPath || os.homedir();
	const minDisk = options.minDiskFreePercent ?? 10;
	const minMemory = options.minMemoryFreePercent ?? 10;
	const reasons: string[] = [];
	let diskFreePercent: number | undefined;
	let memoryFreePercent: number | undefined;
	let error: string | undefined;

	try {
		const stats = fs.statfsSync(targetPath);
		const total = Number(stats.blocks);
		const free = Number(stats.bavail ?? stats.bfree);
		diskFreePercent = percentFree(free, total);
	} catch (probeError) {
		error = probeError instanceof Error ? probeError.message : String(probeError);
		reasons.push(`disk probe failed for ${targetPath}: ${error}`);
	}

	try {
		memoryFreePercent = percentFree(os.freemem(), os.totalmem());
	} catch (probeError) {
		const message =
			probeError instanceof Error ? probeError.message : String(probeError);
		error = error ?? message;
		reasons.push(`memory probe failed: ${message}`);
	}

	if (diskFreePercent === undefined) {
		if (!error) reasons.push("disk free percentage unavailable");
	} else if (diskFreePercent < minDisk) {
		reasons.push(
			`disk free ${diskFreePercent}% is below the configured minimum ${minDisk}%`,
		);
	}
	if (memoryFreePercent === undefined) {
		if (!error) reasons.push("memory free percentage unavailable");
	} else if (memoryFreePercent < minMemory) {
		reasons.push(
			`memory free ${memoryFreePercent}% is below the configured minimum ${minMemory}%`,
		);
	}

	return {
		timestamp,
		ok: reasons.length === 0,
		targetPath,
		...(diskFreePercent !== undefined ? { diskFreePercent } : {}),
		...(memoryFreePercent !== undefined ? { memoryFreePercent } : {}),
		reasons,
		...(error ? { error } : {}),
	};
}
