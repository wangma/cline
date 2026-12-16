import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	listWorkspaceDirectory,
	WorkspaceBrowseError,
	workspaceBrowseHttpStatus,
} from "./fs-browse";

describe("listWorkspaceDirectory", () => {
	let tempRoot: string;
	let allowedRoot: string;
	let outsideRoot: string;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fs-browse-"));
		allowedRoot = path.join(tempRoot, "allowed");
		outsideRoot = path.join(tempRoot, "outside");
		await fs.mkdir(path.join(allowedRoot, "project-b"), { recursive: true });
		await fs.mkdir(path.join(allowedRoot, "project-a"), { recursive: true });
		await fs.writeFile(path.join(allowedRoot, "readme.txt"), "hello");
		await fs.mkdir(outsideRoot, { recursive: true });
		await fs.writeFile(path.join(outsideRoot, "secret.txt"), "secret");
		await fs.symlink(outsideRoot, path.join(allowedRoot, "escape-link"));
	});

	afterEach(async () => {
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("lists directories first then files inside an allowed root", async () => {
		const result = await listWorkspaceDirectory(allowedRoot, {
			allowedRoots: [allowedRoot],
		});

		expect(result.path).toBe(await fs.realpath(allowedRoot));
		expect(result.parent).toBeNull();
		expect(result.truncated).toBe(false);
		expect(result.entries.map((entry) => [entry.name, entry.isDir])).toEqual([
			["project-a", true],
			["project-b", true],
			["readme.txt", false],
		]);
	});

	it("uses defaultPath when no path is requested and walks to a child", async () => {
		const initial = await listWorkspaceDirectory(undefined, {
			allowedRoots: [allowedRoot],
			defaultPath: allowedRoot,
		});
		expect(initial.path).toBe(await fs.realpath(allowedRoot));

		const child = await listWorkspaceDirectory(initial.entries[0].path, {
			allowedRoots: [allowedRoot],
		});
		expect(child.path).toBe(
			path.join(await fs.realpath(allowedRoot), "project-a"),
		);
		expect(child.parent).toBe(await fs.realpath(allowedRoot));
	});

	it("caps the number of returned entries", async () => {
		const result = await listWorkspaceDirectory(allowedRoot, {
			allowedRoots: [allowedRoot],
			maxEntries: 2,
		});

		expect(result.entries).toHaveLength(2);
		expect(result.truncated).toBe(true);
	});

	it("rejects relative, missing, and non-directory paths", async () => {
		await expect(
			listWorkspaceDirectory("relative/path", { allowedRoots: [allowedRoot] }),
		).rejects.toMatchObject({ code: "invalid_path" });
		await expect(
			listWorkspaceDirectory(path.join(allowedRoot, "missing"), {
				allowedRoots: [allowedRoot],
			}),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			listWorkspaceDirectory(path.join(allowedRoot, "readme.txt"), {
				allowedRoots: [allowedRoot],
			}),
		).rejects.toMatchObject({ code: "not_a_directory" });
	});

	it("rejects paths and symlinks outside the allowed roots", async () => {
		await expect(
			listWorkspaceDirectory(outsideRoot, { allowedRoots: [allowedRoot] }),
		).rejects.toMatchObject({ code: "forbidden" });

		const listed = await listWorkspaceDirectory(allowedRoot, {
			allowedRoots: [allowedRoot],
		});
		expect(listed.entries.some((entry) => entry.name === "escape-link")).toBe(
			false,
		);
		await expect(
			listWorkspaceDirectory(path.join(allowedRoot, "escape-link"), {
				allowedRoots: [allowedRoot],
			}),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	it("maps browse errors to HTTP status codes", () => {
		expect(
			workspaceBrowseHttpStatus(
				new WorkspaceBrowseError("forbidden", "outside"),
			),
		).toBe(403);
		expect(
			workspaceBrowseHttpStatus(
				new WorkspaceBrowseError("not_found", "missing"),
			),
		).toBe(404);
		expect(
			workspaceBrowseHttpStatus(
				new WorkspaceBrowseError("invalid_path", "relative"),
			),
		).toBe(400);
	});
});
