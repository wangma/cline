import { promises as fs } from "node:fs";
import path from "node:path";

export type WorkspaceBrowseErrorCode =
	| "invalid_path"
	| "forbidden"
	| "not_found"
	| "not_a_directory"
	| "not_a_file"
	| "permission_denied"
	| "too_large"
	| "not_text"
	| "already_exists"
	| "io_error";

export class WorkspaceBrowseError extends Error {
	readonly code: WorkspaceBrowseErrorCode;

	constructor(code: WorkspaceBrowseErrorCode, message: string) {
		super(message);
		this.name = "WorkspaceBrowseError";
		this.code = code;
	}
}

export type WorkspaceListEntry = {
	name: string;
	isDir: boolean;
	path: string;
};

export type WorkspaceListResult = {
	path: string;
	parent: string | null;
	roots: string[];
	entries: WorkspaceListEntry[];
	truncated: boolean;
};

const DEFAULT_MAX_ENTRIES = 500;

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return (
		relative === "" ||
		(!relative.startsWith("..") && !path.isAbsolute(relative))
	);
}

async function realRoot(root: string): Promise<string | null> {
	try {
		return await fs.realpath(root);
	} catch {
		return null;
	}
}

export function mapWorkspaceFsError(
	error: unknown,
	notFoundMessage = "Folder does not exist.",
): WorkspaceBrowseError {
	const code =
		error && typeof error === "object" && "code" in error
			? String((error as { code?: unknown }).code)
			: "";
	if (code === "ENOENT" || code === "ENOTDIR") {
		return new WorkspaceBrowseError("not_found", notFoundMessage);
	}
	if (code === "EACCES" || code === "EPERM") {
		return new WorkspaceBrowseError("permission_denied", "Permission denied.");
	}
	return new WorkspaceBrowseError(
		"io_error",
		error instanceof Error ? error.message : String(error),
	);
}

/**
 * List one directory inside an explicitly allow-listed set of roots. Contains
 * symlink escapes via realpath, refuses non-directories, and caps the number
 * of returned entries.
 */
export async function listWorkspaceDirectory(
	requestedPath: string | undefined,
	options: {
		allowedRoots: string[];
		defaultPath?: string;
		maxEntries?: number;
	},
): Promise<WorkspaceListResult> {
	const rawRequested = requestedPath?.trim();
	const targetInput = rawRequested || options.defaultPath?.trim();
	if (!targetInput) {
		throw new WorkspaceBrowseError(
			"invalid_path",
			"An absolute folder path is required.",
		);
	}
	if (!path.isAbsolute(targetInput)) {
		throw new WorkspaceBrowseError(
			"invalid_path",
			"Folder path must be absolute.",
		);
	}

	const lexicalRoots = options.allowedRoots
		.map((root) => root.trim())
		.filter(Boolean)
		.map((root) => path.resolve(root));
	const realRoots = (
		await Promise.all(lexicalRoots.map((root) => realRoot(root)))
	).filter((root): root is string => Boolean(root));
	if (realRoots.length === 0) {
		throw new WorkspaceBrowseError(
			"forbidden",
			"No browsable workspace roots are configured.",
		);
	}

	const lexicalTarget = path.resolve(targetInput);
	if (!realRoots.some((root) => isInside(root, lexicalTarget))) {
		throw new WorkspaceBrowseError(
			"forbidden",
			"Folder is outside the allowed roots.",
		);
	}

	let realTarget: string;
	try {
		realTarget = await fs.realpath(lexicalTarget);
	} catch (error) {
		throw mapWorkspaceFsError(error);
	}
	if (!realRoots.some((root) => isInside(root, realTarget))) {
		throw new WorkspaceBrowseError(
			"forbidden",
			"Folder is outside the allowed roots.",
		);
	}

	let stat;
	try {
		stat = await fs.stat(realTarget);
	} catch (error) {
		throw mapWorkspaceFsError(error);
	}
	if (!stat.isDirectory()) {
		throw new WorkspaceBrowseError(
			"not_a_directory",
			"Selected path is not a folder.",
		);
	}

	let dirents;
	try {
		dirents = await fs.readdir(realTarget, { withFileTypes: true });
	} catch (error) {
		throw mapWorkspaceFsError(error);
	}

	const entries: WorkspaceListEntry[] = [];
	for (const dirent of dirents) {
		const entryPath = path.join(realTarget, dirent.name);
		let isDir = dirent.isDirectory();
		if (dirent.isSymbolicLink()) {
			try {
				const linkedRealPath = await fs.realpath(entryPath);
				if (!realRoots.some((root) => isInside(root, linkedRealPath))) {
					continue;
				}
				const linkedStat = await fs.stat(linkedRealPath);
				isDir = linkedStat.isDirectory();
			} catch {
				// Broken or unreadable symlinks are hidden from the browser.
				continue;
			}
		}
		entries.push({ name: dirent.name, isDir, path: entryPath });
	}
	entries.sort((left, right) => {
		if (left.isDir !== right.isDir) return left.isDir ? -1 : 1;
		return left.name.localeCompare(right.name);
	});

	const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
	const truncated = entries.length > maxEntries;
	const parentCandidate = path.dirname(realTarget);
	const parent = realRoots.some((root) => isInside(root, parentCandidate))
		? parentCandidate
		: null;

	return {
		path: realTarget,
		parent,
		roots: realRoots,
		entries: truncated ? entries.slice(0, maxEntries) : entries,
		truncated,
	};
}

export function workspaceBrowseHttpStatus(error: unknown): number {
	if (error instanceof WorkspaceBrowseError) {
		switch (error.code) {
			case "forbidden":
			case "permission_denied":
				return 403;
			case "not_found":
				return 404;
			case "already_exists":
				return 409;
			case "too_large":
				return 413;
			case "not_text":
				return 415;
			case "invalid_path":
			case "not_a_directory":
			case "not_a_file":
				return 400;
			default:
				return 500;
		}
	}
	return 500;
}
