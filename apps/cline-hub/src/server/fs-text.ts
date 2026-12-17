import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { mapWorkspaceFsError, WorkspaceBrowseError } from "./fs-browse";

/** Largest text file the phone may read or write through fs.read / fs.write. */
export const MAX_TEXT_FILE_BYTES = 128 * 1024;

export type WorkspaceTextFile = {
	path: string;
	name: string;
	size: number;
	modifiedAt: string;
	content: string;
};

export type WorkspaceTextWriteResult = {
	path: string;
	name: string;
	size: number;
	created: boolean;
	modifiedAt: string;
};

type WorkspaceTextOptions = {
	allowedRoots: string[];
	maxBytes?: number;
};

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return (
		relative === "" ||
		(!relative.startsWith("..") && !path.isAbsolute(relative))
	);
}

async function resolveRoots(allowedRoots: string[]): Promise<string[]> {
	const lexicalRoots = allowedRoots
		.map((root) => root.trim())
		.filter(Boolean)
		.map((root) => path.resolve(root));
	const realRoots = (
		await Promise.all(
			lexicalRoots.map(async (root) => {
				try {
					return await fs.realpath(root);
				} catch {
					return null;
				}
			}),
		)
	).filter((root): root is string => Boolean(root));
	if (realRoots.length === 0) {
		throw new WorkspaceBrowseError(
			"forbidden",
			"No browsable workspace roots are configured.",
		);
	}
	return realRoots;
}

function assertLexicallyAllowed(
	realRoots: string[],
	lexicalTarget: string,
	label: string,
): void {
	if (!realRoots.some((root) => isInside(root, lexicalTarget))) {
		throw new WorkspaceBrowseError(
			"forbidden",
			`${label} is outside the allowed roots.`,
		);
	}
}

function requireAbsolutePath(
	requestedPath: string | undefined,
	label: string,
): string {
	const raw = typeof requestedPath === "string" ? requestedPath.trim() : "";
	if (!raw) {
		throw new WorkspaceBrowseError(
			"invalid_path",
			`An absolute ${label} path is required.`,
		);
	}
	if (!path.isAbsolute(raw)) {
		throw new WorkspaceBrowseError(
			"invalid_path",
			`${label} path must be absolute.`,
		);
	}
	return path.resolve(raw);
}

function decodeStrictText(buffer: Buffer): string {
	if (buffer.includes(0)) {
		throw new WorkspaceBrowseError(
			"not_text",
			"File looks binary (contains a NUL byte).",
		);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		throw new WorkspaceBrowseError("not_text", "File is not valid UTF-8 text.");
	}
}

function assertTextContent(content: unknown, maxBytes: number): Buffer {
	if (typeof content !== "string") {
		throw new WorkspaceBrowseError("invalid_path", "File content must be a string.");
	}
	const buffer = Buffer.from(content, "utf8");
	if (buffer.includes(0)) {
		throw new WorkspaceBrowseError(
			"not_text",
			"File content looks binary (contains a NUL byte).",
		);
	}
	if (buffer.byteLength > maxBytes) {
		throw new WorkspaceBrowseError(
			"too_large",
			`File exceeds the ${Math.round(maxBytes / 1024)} KB text limit.`,
		);
	}
	return buffer;
}

/**
 * Read a UTF-8 text file inside an allow-listed root. Rejects binaries, files
 * over the text limit, and symlink escapes (realpath must stay inside a root).
 */
export async function readWorkspaceTextFile(
	requestedPath: string,
	options: WorkspaceTextOptions,
): Promise<WorkspaceTextFile> {
	const lexicalTarget = requireAbsolutePath(requestedPath, "File");
	const maxBytes = options.maxBytes ?? MAX_TEXT_FILE_BYTES;
	const realRoots = await resolveRoots(options.allowedRoots);
	assertLexicallyAllowed(realRoots, lexicalTarget, "File");

	let realTarget: string;
	try {
		realTarget = await fs.realpath(lexicalTarget);
	} catch (error) {
		throw mapWorkspaceFsError(error, "File does not exist.");
	}
	assertLexicallyAllowed(realRoots, realTarget, "File");

	let stat: Awaited<ReturnType<typeof fs.stat>>;
	try {
		stat = await fs.stat(realTarget);
	} catch (error) {
		throw mapWorkspaceFsError(error, "File does not exist.");
	}
	if (stat.isDirectory()) {
		throw new WorkspaceBrowseError("not_a_file", "Selected path is not a file.");
	}
	if (stat.size > maxBytes) {
		throw new WorkspaceBrowseError(
			"too_large",
			`File exceeds the ${Math.round(maxBytes / 1024)} KB text limit.`,
		);
	}

	let buffer: Buffer;
	try {
		buffer = await fs.readFile(realTarget);
	} catch (error) {
		throw mapWorkspaceFsError(error, "File does not exist.");
	}
	if (buffer.byteLength > maxBytes) {
		throw new WorkspaceBrowseError(
			"too_large",
			`File exceeds the ${Math.round(maxBytes / 1024)} KB text limit.`,
		);
	}
	const content = decodeStrictText(buffer);

	return {
		path: realTarget,
		name: path.basename(realTarget),
		size: buffer.byteLength,
		modifiedAt: stat.mtime.toISOString(),
		content,
	};
}


/**
 * Write a UTF-8 text file inside an allow-listed root. Writes are atomic
 * (temp file + rename), refuse symlink targets, and do not overwrite existing
 * files unless `overwrite: true` is passed.
 */
export async function writeWorkspaceTextFile(
	requestedPath: string,
	content: string,
	options: WorkspaceTextOptions & { overwrite?: boolean },
): Promise<WorkspaceTextWriteResult> {
	const maxBytes = options.maxBytes ?? MAX_TEXT_FILE_BYTES;
	const buffer = assertTextContent(content, maxBytes);
	const lexicalTarget = requireAbsolutePath(requestedPath, "File");
	const realRoots = await resolveRoots(options.allowedRoots);
	assertLexicallyAllowed(realRoots, lexicalTarget, "File");

	const name = path.basename(lexicalTarget);
	if (!name || name === "." || name === "..") {
		throw new WorkspaceBrowseError("invalid_path", "File name is invalid.");
	}

	let realParent: string;
	try {
		realParent = await fs.realpath(path.dirname(lexicalTarget));
	} catch (error) {
		throw mapWorkspaceFsError(error, "Parent folder does not exist.");
	}
	assertLexicallyAllowed(realRoots, realParent, "File");
	const parentStat = await fs.stat(realParent).catch((error) => {
		throw mapWorkspaceFsError(error, "Parent folder does not exist.");
	});
	if (!parentStat.isDirectory()) {
		throw new WorkspaceBrowseError(
			"not_a_directory",
			"Parent path is not a folder.",
		);
	}

	const targetPath = path.join(realParent, name);
	let existed = false;
	try {
		const existing = await fs.lstat(targetPath);
		existed = true;
		if (existing.isSymbolicLink()) {
			throw new WorkspaceBrowseError(
				"forbidden",
				"Refusing to write through a symlink.",
			);
		}
		if (existing.isDirectory()) {
			throw new WorkspaceBrowseError("not_a_file", "Selected path is a folder.");
		}
		if (!options.overwrite) {
			throw new WorkspaceBrowseError(
				"already_exists",
				"File already exists; pass overwrite to replace it.",
			);
		}
	} catch (error) {
		if (error instanceof WorkspaceBrowseError) throw error;
		const code =
			error && typeof error === "object" && "code" in error
				? String((error as { code?: unknown }).code)
				: "";
		if (code !== "ENOENT") {
			throw mapWorkspaceFsError(error);
		}
	}

	const tmpPath = path.join(
		realParent,
		`.${name}.${randomUUID().slice(0, 8)}.tmp`,
	);
	try {
		await fs.writeFile(tmpPath, buffer);
		await fs.rename(tmpPath, targetPath);
	} catch (error) {
		await fs.rm(tmpPath, { force: true }).catch(() => {});
		throw mapWorkspaceFsError(error);
	}

	const stat = await fs.stat(targetPath).catch((error) => {
		throw mapWorkspaceFsError(error);
	});
	return {
		path: targetPath,
		name,
		size: buffer.byteLength,
		created: !existed,
		modifiedAt: stat.mtime.toISOString(),
	};
}

