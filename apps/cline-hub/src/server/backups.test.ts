import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cleanupSnapshots,
	createWorkspaceSnapshot,
	listWorkspaceSnapshots,
	renameSnapshotForSession,
} from "./backups";

async function sha256Of(filePath: string): Promise<string> {
	const data = await fs.readFile(filePath);
	return createHash("sha256").update(data).digest("hex");
}

function tarListing(archivePath: string): string[] {
	const result = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
	expect(result.status).toBe(0);
	return String(result.stdout ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

describe("pre-task workspace snapshots", () => {
	let tempRoot: string;
	let workspace: string;
	let backupDir: string;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-backups-test-"));
		workspace = path.join(tempRoot, "workspace");
		backupDir = path.join(tempRoot, "backups");
		await fs.mkdir(path.join(workspace, "src"), { recursive: true });
		await fs.mkdir(path.join(workspace, "node_modules", "pkg"), { recursive: true });
		await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
		await fs.writeFile(path.join(workspace, "note.md"), "# notes\n");
		await fs.writeFile(path.join(workspace, "src", "app.ts"), "export const x = 1;\n");
		await fs.writeFile(path.join(workspace, "node_modules", "pkg", "index.js"), "dep");
		await fs.writeFile(path.join(workspace, ".env"), "SECRET=1");
		await fs.writeFile(path.join(workspace, ".env.local"), "SECRET=2");
		await fs.writeFile(path.join(workspace, "secret.pem"), "key");
		await fs.writeFile(path.join(workspace, "debug.log"), "log");
		await fs.writeFile(path.join(workspace, "secrets.env"), "ROOM_SECRET=x");
		await fs.writeFile(path.join(workspace, ".git", "config"), "git");
	});

	afterEach(async () => {
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("creates a tar.gz + sha256 + manifest that skips secrets and build junk", async () => {
		const now = new Date("2026-12-18T10:00:00.000Z");
		const record = await createWorkspaceSnapshot(workspace, {
			backupDir,
			now,
		});
		expect(record.sessionId).toBeNull();
		expect(record.bytes).toBeGreaterThan(0);
		expect(record.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(record.sha256).toBe(await sha256Of(record.archivePath));
		expect(await fs.readFile(record.sha256Path, "utf8")).toBe(
			`${record.sha256}  ${path.basename(record.archivePath)}\n`,
		);
		const manifest = JSON.parse(await fs.readFile(record.manifestPath, "utf8"));
		expect(manifest.archivePath).toBe(record.archivePath);

		const listing = tarListing(record.archivePath);
		expect(listing.some((entry) => entry.endsWith("note.md"))).toBe(true);
		expect(listing.some((entry) => entry.endsWith(path.join("src", "app.ts")))).toBe(true);
		for (const forbidden of [
			"node_modules",
			".env",
			"secret.pem",
			"debug.log",
			"secrets.env",
			".git",
		]) {
			expect(
				listing.some((entry) => entry === forbidden || entry.includes(`${forbidden}/`) || entry.endsWith(`/${forbidden}`)),
			).toBe(false);
		}
	});

	it("renames a pending snapshot once the sessionId is known", async () => {
		const record = await createWorkspaceSnapshot(workspace, {
			backupDir,
			now: new Date("2026-12-18T10:00:00.000Z"),
		});
		const renamed = await renameSnapshotForSession(record, "sess-123");
		expect(renamed.sessionId).toBe("sess-123");
		expect(path.basename(renamed.archivePath)).toMatch(/^sess-123-\d{8}T\d{6}Z\.tar\.gz$/);
		await expect(fs.stat(record.archivePath)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await sha256Of(renamed.archivePath)).toBe(renamed.sha256);

		const listed = await listWorkspaceSnapshots(backupDir);
		expect(listed).toHaveLength(1);
		expect(listed[0].sessionId).toBe("sess-123");
	});

	it("cleans snapshots by sessionId, by age, and by size budget", async () => {
		const old = await createWorkspaceSnapshot(workspace, {
			backupDir,
			now: new Date("2026-12-16T00:00:00.000Z"),
		});
		const keep = await createWorkspaceSnapshot(workspace, {
			backupDir,
			sessionId: "sess-keep",
			now: new Date("2026-12-18T09:00:00.000Z"),
		});
		const drop = await createWorkspaceSnapshot(workspace, {
			backupDir,
			sessionId: "sess-drop",
			now: new Date("2026-12-18T09:30:00.000Z"),
		});

		const bySession = await cleanupSnapshots({
			backupDir,
			sessionId: "sess-drop",
			now: new Date("2026-12-18T10:00:00.000Z"),
		});
		const sessionRemovals = bySession.removed.filter(
			(item) => item.reason === "session_cleanup",
		);
		expect(sessionRemovals.map((item) => item.archivePath)).toEqual([drop.archivePath]);
		const expiredRemovals = bySession.removed.filter((item) => item.reason === "expired");
		expect(expiredRemovals.map((item) => item.archivePath)).toEqual([old.archivePath]);
		await expect(fs.stat(drop.archivePath)).rejects.toMatchObject({ code: "ENOENT" });

		const afterExpiry = await cleanupSnapshots({
			backupDir,
			now: new Date("2026-12-18T10:00:00.000Z"),
		});
		expect(afterExpiry.removed).toEqual([]);

		const budget = await cleanupSnapshots({
			backupDir,
			now: new Date("2026-12-18T10:00:00.000Z"),
			maxTotalBytes: 1,
		});
		expect(budget.removed.map((item) => item.archivePath)).toEqual([keep.archivePath]);
		expect(budget.removed[0].reason).toBe("size_budget");
		expect(await listWorkspaceSnapshots(backupDir)).toHaveLength(0);

		const fresh = await createWorkspaceSnapshot(workspace, {
			backupDir,
			sessionId: "sess-all",
			now: new Date("2026-12-18T10:00:00.000Z"),
		});
		const allResult = await cleanupSnapshots({
			backupDir,
			all: true,
			now: new Date("2026-12-18T10:00:00.000Z"),
		});
		expect(allResult.removed.map((item) => item.archivePath)).toEqual([fresh.archivePath]);
		await expect(fs.stat(fresh.archivePath)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects a missing workspace and an empty listing for a fresh dir", async () => {
		await expect(
			createWorkspaceSnapshot(path.join(tempRoot, "missing"), { backupDir }),
		).rejects.toThrow(/does not exist/);
		expect(await listWorkspaceSnapshots(path.join(tempRoot, "nope"))).toEqual([]);
	});

	it("aborts an oversized snapshot and removes the partial archive", async () => {
		await fs.writeFile(
			path.join(workspace, "large.bin"),
			randomBytes(2 * 1024 * 1024),
		);
		await expect(
			createWorkspaceSnapshot(workspace, {
				backupDir,
				maxBytes: 64 * 1024,
				timeoutMs: 10_000,
			}),
		).rejects.toThrow(/exceeded/);
		expect(await listWorkspaceSnapshots(backupDir)).toEqual([]);
		const buckets = await fs.readdir(backupDir);
		expect(buckets).toHaveLength(1);
		expect(await fs.readdir(path.join(backupDir, buckets[0]))).toEqual([]);
	});

	it("aborts a snapshot that exceeds the timeout and removes the partial archive", async () => {
		await expect(
			createWorkspaceSnapshot(workspace, {
				backupDir,
				timeoutMs: 1,
			}),
		).rejects.toThrow(/timed out/);
		expect(await listWorkspaceSnapshots(backupDir)).toEqual([]);
		const buckets = await fs.readdir(backupDir);
		expect(buckets).toHaveLength(1);
		expect(await fs.readdir(path.join(backupDir, buckets[0]))).toEqual([]);
	});
});
