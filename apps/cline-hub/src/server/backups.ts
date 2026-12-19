import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/** Temporary pre-task snapshots live under the OS temp dir unless overridden. */
export const DEFAULT_BACKUP_DIR_NAME = "cline-pre-task-backups";
export const MAX_BACKUP_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_BACKUP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Hard limits for one snapshot so a huge workspace cannot fill the backup
 * filesystem or stall session creation (the bridge waits 30s for session.create).
 */
export const MAX_BACKUP_SNAPSHOT_BYTES = 512 * 1024 * 1024;
export const MAX_BACKUP_SNAPSHOT_MS = 15_000;

/** Directories/patterns never copied into a pre-task snapshot. */
export const BACKUP_EXCLUDES = [
	"node_modules",
	"dist",
	"build",
	".cache",
	"target",
	"*.log",
	".env",
	".env.*",
	"*.pem",
	"id_rsa",
	"id_rsa.*",
	"secrets.env",
	".git",
];

export type BackupSnapshotInfo = {
	sessionId: string | null;
	workspaceRoot: string;
	archivePath: string;
	sha256Path: string;
	manifestPath: string;
	sha256: string;
	bytes: number;
	createdAt: string;
	excluded: string[];
};

export type BackupCleanupResult = {
	removed: Array<{ archivePath: string; sessionId: string | null; reason: string }>;
	keptBytes: number;
};

export function resolveBackupDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.CLINE_HUB_BACKUP_DIR?.trim();
	return override || path.join(os.tmpdir(), DEFAULT_BACKUP_DIR_NAME);
}

function workspaceKey(workspaceRoot: string): string {
	return createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 12);
}

function safePart(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "pending";
}

function hashFile(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

function runTarSnapshot(
	args: string[],
	options: { archivePath: string; maxBytes: number; timeoutMs: number },
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn("tar", args, { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		let settled = false;
		let stopReason: string | null = null;
		let timeout: NodeJS.Timeout | null = null;
		let poll: NodeJS.Timeout | null = null;
		let forceKill: NodeJS.Timeout | null = null;

		const clearTimers = () => {
			if (timeout) clearTimeout(timeout);
			if (poll) clearInterval(poll);
			if (forceKill) clearTimeout(forceKill);
			timeout = null;
			poll = null;
			forceKill = null;
		};

		const stop = (reason: string) => {
			if (settled || stopReason) return;
			stopReason = reason;
			if (poll) {
				clearInterval(poll);
				poll = null;
			}
			if (timeout) {
				clearTimeout(timeout);
				timeout = null;
			}
			try {
				child.kill("SIGTERM");
			} catch {
				// Child may already be gone.
			}
			forceKill = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Child may already be gone.
				}
			}, 2000);
			forceKill.unref?.();
		};

		child.stderr?.on("data", (chunk) => {
			if (stderr.length < 400) stderr += String(chunk);
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimers();
			reject(new Error(`tar failed to start: ${error.message}`));
		});
		child.on("close", (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimers();
			if (stopReason) {
				reject(new Error(stopReason));
				return;
			}
			if (code !== 0) {
				const detail = stderr.trim().slice(0, 200);
				const suffix = signal ? ` (${signal})` : "";
				reject(
					new Error(
						`tar exited with ${code}${suffix}${detail ? `: ${detail}` : ""}`,
					),
				);
				return;
			}
			resolve();
		});

		timeout = setTimeout(() => {
			stop(`snapshot timed out after ${options.timeoutMs}ms`);
		}, options.timeoutMs);
		timeout.unref?.();
		poll = setInterval(() => {
			void fs
				.stat(options.archivePath)
				.then((stat) => {
					if (stat.size > options.maxBytes) {
						stop(
							`snapshot exceeded ${options.maxBytes} bytes (current ${stat.size} bytes)`,
						);
					}
				})
				.catch(() => {
					// Archive is not created yet; keep polling.
				});
		}, 250);
		poll.unref?.();
	});
}

async function removeSnapshotFiles(record: BackupSnapshotInfo): Promise<void> {
	await Promise.all([
		fs.rm(record.archivePath, { force: true }),
		fs.rm(record.sha256Path, { force: true }),
		fs.rm(record.manifestPath, { force: true }),
	]);
}

export async function discardSnapshot(record: BackupSnapshotInfo): Promise<void> {
	await removeSnapshotFiles(record);
}

export async function createWorkspaceSnapshot(
	workspaceRoot: string,
	options: {
		sessionId?: string | null;
		deviceId?: string | null;
		backupDir?: string;
		now?: Date;
		maxBytes?: number;
		timeoutMs?: number;
	} = {},
): Promise<BackupSnapshotInfo> {
	const backupDir = options.backupDir ?? resolveBackupDir();
	const now = options.now ?? new Date();
	const maxBytes = options.maxBytes ?? MAX_BACKUP_SNAPSHOT_BYTES;
	const timeoutMs = options.timeoutMs ?? MAX_BACKUP_SNAPSHOT_MS;
	const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
	const bucket = options.deviceId?.trim() || workspaceKey(workspaceRoot);
	const dir = path.join(backupDir, safePart(bucket));
	await fs.mkdir(dir, { recursive: true });
	const sessionPart = safePart(options.sessionId ?? "pending");
	const archivePath = path.join(dir, `${sessionPart}-${stamp}.tar.gz`);
	const rootStat = await fs.stat(workspaceRoot).catch(() => null);
	if (!rootStat || !rootStat.isDirectory()) {
		throw new Error(`Workspace folder does not exist: ${workspaceRoot}`);
	}

	const args = ["-czf", archivePath, "-C", workspaceRoot];
	for (const pattern of BACKUP_EXCLUDES) args.push(`--exclude=${pattern}`);
	args.push(".");
	let bytes: number;
	try {
		await runTarSnapshot(args, { archivePath, maxBytes, timeoutMs });
		const stat = await fs.stat(archivePath);
		if (stat.size > maxBytes) {
			throw new Error(`snapshot exceeded ${maxBytes} bytes (final ${stat.size} bytes)`);
		}
		bytes = stat.size;
	} catch (error) {
		await fs.rm(archivePath, { force: true }).catch(() => {});
		throw error;
	}

	const sha256 = await hashFile(archivePath);
	const sha256Path = `${archivePath}.sha256`;
	const manifestPath = archivePath.replace(/\.tar\.gz$/, ".json");
	const record: BackupSnapshotInfo = {
		sessionId: options.sessionId ?? null,
		workspaceRoot,
		archivePath,
		sha256Path,
		manifestPath,
		sha256,
		bytes,
		createdAt: now.toISOString(),
		excluded: [...BACKUP_EXCLUDES],
	};
	await fs.writeFile(sha256Path, `${sha256}  ${path.basename(archivePath)}\n`, "utf8");
	await fs.writeFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
	return record;
}

/** Rename a pre-session snapshot once the Hub assigns a real sessionId. */
export async function renameSnapshotForSession(
	record: BackupSnapshotInfo,
	sessionId: string,
): Promise<BackupSnapshotInfo> {
	const dir = path.dirname(record.archivePath);
	const stamp = path
		.basename(record.archivePath)
		.replace(/^.*?-(\d{8}T\d{6}Z)\.tar\.gz$/, "$1");
	const base = `${safePart(sessionId)}-${stamp}`;
	const archivePath = path.join(dir, `${base}.tar.gz`);
	const sha256Path = `${archivePath}.sha256`;
	const manifestPath = archivePath.replace(/\.tar\.gz$/, ".json");
	const updated: BackupSnapshotInfo = {
		...record,
		sessionId,
		archivePath,
		sha256Path,
		manifestPath,
	};
	await fs.rename(record.archivePath, archivePath);
	await fs.writeFile(sha256Path, `${record.sha256}  ${path.basename(archivePath)}\n`, "utf8");
	await fs.rm(record.sha256Path, { force: true });
	await fs.rm(record.manifestPath, { force: true });
	await fs.writeFile(manifestPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
	return updated;
}

/** Read every manifest under the backup dir (newest first), skipping strays. */
export async function listWorkspaceSnapshots(
	backupDir: string = resolveBackupDir(),
): Promise<BackupSnapshotInfo[]> {
	let buckets: string[];
	try {
		const entries = await fs.readdir(backupDir, { withFileTypes: true });
		buckets = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return [];
	}
	const snapshots: BackupSnapshotInfo[] = [];
	for (const bucket of buckets) {
		const dir = path.join(backupDir, bucket);
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
				if (
					parsed &&
					typeof parsed === "object" &&
					typeof parsed.archivePath === "string" &&
					typeof parsed.sha256 === "string" &&
					typeof parsed.createdAt === "string"
				) {
					snapshots.push(parsed as BackupSnapshotInfo);
				}
			} catch {
				// Ignore corrupt or partial manifests.
			}
		}
	}
	snapshots.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	return snapshots;
}

/**
 * Remove orphan snapshots (older than 24h or over the total size budget) and
 * optionally all snapshots for one session. Never touches workspace files.
 */
export async function cleanupSnapshots(
	options: {
		backupDir?: string;
		sessionId?: string | null;
		all?: boolean;
		now?: Date;
		maxAgeMs?: number;
		maxTotalBytes?: number;
	} = {},
): Promise<BackupCleanupResult> {
	const backupDir = options.backupDir ?? resolveBackupDir();
	const now = options.now ?? new Date();
	const maxAgeMs = options.maxAgeMs ?? MAX_BACKUP_AGE_MS;
	const maxTotalBytes = options.maxTotalBytes ?? MAX_BACKUP_TOTAL_BYTES;
	const snapshots = await listWorkspaceSnapshots(backupDir);
	const removed: BackupCleanupResult["removed"] = [];
	const survivors: BackupSnapshotInfo[] = [];

	for (const snapshot of snapshots) {
		const expired = now.getTime() - Date.parse(snapshot.createdAt) > maxAgeMs;
		const matchesSession =
			options.all === true ||
			(options.sessionId != null &&
				options.sessionId !== "" &&
				snapshot.sessionId === options.sessionId);
		if (expired || matchesSession) {
			await removeSnapshotFiles(snapshot);
			removed.push({
				archivePath: snapshot.archivePath,
				sessionId: snapshot.sessionId ?? null,
				reason: matchesSession ? "session_cleanup" : "expired",
			});
			continue;
		}
		survivors.push(snapshot);
	}

	let keptBytes = survivors.reduce((sum, item) => sum + (item.bytes || 0), 0);
	for (let index = survivors.length - 1; index >= 0 && keptBytes > maxTotalBytes; index -= 1) {
		const snapshot = survivors[index];
		await removeSnapshotFiles(snapshot);
		keptBytes -= snapshot.bytes || 0;
		removed.push({
			archivePath: snapshot.archivePath,
			sessionId: snapshot.sessionId ?? null,
			reason: "size_budget",
		});
	}

	return { removed, keptBytes: Math.max(0, keptBytes) };
}

