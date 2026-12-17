import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceBrowseHttpStatus } from "./fs-browse";
import {
	MAX_TEXT_FILE_BYTES,
	readWorkspaceTextFile,
	writeWorkspaceTextFile,
} from "./fs-text";

describe("workspace text files", () => {
	let tempRoot: string;
	let allowedRoot: string;
	let outsideRoot: string;
	let escapeLink: string;

	beforeEach(async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cline-fs-text-"));
		allowedRoot = path.join(tempRoot, "allowed");
		outsideRoot = path.join(tempRoot, "outside");
		await fs.mkdir(path.join(allowedRoot, "folder"), { recursive: true });
		await fs.mkdir(outsideRoot, { recursive: true });
		await fs.writeFile(path.join(allowedRoot, "hello.md"), "# 你好\n");
		await fs.writeFile(path.join(outsideRoot, "secret.txt"), "secret");
		escapeLink = path.join(allowedRoot, "escape-link");
		await fs.symlink(outsideRoot, escapeLink);
	});

	afterEach(async () => {
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it("reads a UTF-8 text file with metadata", async () => {
		const file = path.join(allowedRoot, "hello.md");
		const result = await readWorkspaceTextFile(file, {
			allowedRoots: [allowedRoot],
		});
		expect(result.path).toBe(await fs.realpath(file));
		expect(result.name).toBe("hello.md");
		expect(result.content).toBe("# 你好\n");
		expect(result.size).toBe(Buffer.byteLength("# 你好\n", "utf8"));
		expect(Number.isNaN(Date.parse(result.modifiedAt))).toBe(false);
	});

	it("rejects directories, missing files, and invalid paths", async () => {
		const options = { allowedRoots: [allowedRoot] };
		await expect(
			readWorkspaceTextFile(path.join(allowedRoot, "folder"), options),
		).rejects.toMatchObject({ code: "not_a_file" });
		await expect(
			readWorkspaceTextFile(path.join(allowedRoot, "missing.txt"), options),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			readWorkspaceTextFile("relative/hello.md", options),
		).rejects.toMatchObject({ code: "invalid_path" });
		await expect(readWorkspaceTextFile("", options)).rejects.toMatchObject({
			code: "invalid_path",
		});
	});

	it("rejects paths and symlinks outside allowed roots", async () => {
		const options = { allowedRoots: [allowedRoot] };
		await expect(
			readWorkspaceTextFile(path.join(outsideRoot, "secret.txt"), options),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(
			readWorkspaceTextFile(path.join(escapeLink, "secret.txt"), options),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	it("rejects binary files, invalid UTF-8, and oversized files", async () => {
		const options = { allowedRoots: [allowedRoot] };
		const binary = path.join(allowedRoot, "binary.bin");
		await fs.writeFile(binary, Buffer.from([0x00, 0x01, 0x02]));
		await expect(readWorkspaceTextFile(binary, options)).rejects.toMatchObject(
			{ code: "not_text" },
		);

		const invalidUtf8 = path.join(allowedRoot, "invalid.txt");
		await fs.writeFile(invalidUtf8, Buffer.from([0xff, 0xfe, 0xfd]));
		await expect(
			readWorkspaceTextFile(invalidUtf8, options),
		).rejects.toMatchObject({ code: "not_text" });

		const big = path.join(allowedRoot, "big.txt");
		await fs.writeFile(big, "a".repeat(MAX_TEXT_FILE_BYTES + 1));
		await expect(readWorkspaceTextFile(big, options)).rejects.toMatchObject({
			code: "too_large",
		});
	});

	it("writes a new text file and refuses to overwrite by default", async () => {
		const options = { allowedRoots: [allowedRoot] };
		const target = path.join(allowedRoot, "notes.md");
		const created = await writeWorkspaceTextFile(target, "第一行\n", options);
		expect(created.name).toBe("notes.md");
		expect(created.created).toBe(true);
		expect(created.size).toBe(Buffer.byteLength("第一行\n", "utf8"));
		expect(await fs.readFile(target, "utf8")).toBe("第一行\n");

		await expect(
			writeWorkspaceTextFile(target, "第二行", options),
		).rejects.toMatchObject({ code: "already_exists" });

		const replaced = await writeWorkspaceTextFile(target, "第二行", {
			...options,
			overwrite: true,
		});
		expect(replaced.created).toBe(false);
		expect(await fs.readFile(target, "utf8")).toBe("第二行");
		const roundTrip = await readWorkspaceTextFile(target, options);
		expect(roundTrip.content).toBe("第二行");
	});

	it("rejects unsafe writes", async () => {
		const options = { allowedRoots: [allowedRoot] };
		await expect(
			writeWorkspaceTextFile(path.join(outsideRoot, "x.txt"), "x", options),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(
			writeWorkspaceTextFile(path.join(escapeLink, "x.txt"), "x", options),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(
			writeWorkspaceTextFile(
				path.join(allowedRoot, "missing-dir", "x.txt"),
				"x",
				options,
			),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			writeWorkspaceTextFile(path.join(allowedRoot, "folder"), "x", {
				...options,
				overwrite: true,
			}),
		).rejects.toMatchObject({ code: "not_a_file" });
		await expect(
			writeWorkspaceTextFile("relative.txt", "x", options),
		).rejects.toMatchObject({ code: "invalid_path" });
		await expect(
			writeWorkspaceTextFile(
				path.join(allowedRoot, "big.txt"),
				"a".repeat(MAX_TEXT_FILE_BYTES + 1),
				options,
			),
		).rejects.toMatchObject({ code: "too_large" });
		await expect(
			writeWorkspaceTextFile(path.join(allowedRoot, "nul.txt"), "a\0b", options),
		).rejects.toMatchObject({ code: "not_text" });

		const symlinkTarget = path.join(allowedRoot, "link.txt");
		await fs.symlink(path.join(allowedRoot, "hello.md"), symlinkTarget);
		await expect(
			writeWorkspaceTextFile(symlinkTarget, "x", { ...options, overwrite: true }),
		).rejects.toMatchObject({ code: "forbidden" });
	});

	it("maps text file error codes to HTTP status codes", async () => {
		const options = { allowedRoots: [allowedRoot] };
		const conflict = await writeWorkspaceTextFile(
			path.join(allowedRoot, "dup.txt"),
			"one",
			options,
		);
		expect(conflict.created).toBe(true);
		const error = await writeWorkspaceTextFile(
			path.join(allowedRoot, "dup.txt"),
			"two",
			options,
		).catch((caught: unknown) => caught);
		expect(workspaceBrowseHttpStatus(error)).toBe(409);

		const tooLarge = await writeWorkspaceTextFile(
			path.join(allowedRoot, "big2.txt"),
			"a".repeat(MAX_TEXT_FILE_BYTES + 1),
			options,
		).catch((caught: unknown) => caught);
		expect(workspaceBrowseHttpStatus(tooLarge)).toBe(413);

		const missing = await readWorkspaceTextFile(
			path.join(allowedRoot, "missing.txt"),
			options,
		).catch((caught: unknown) => caught);
		expect(workspaceBrowseHttpStatus(missing)).toBe(404);

		const binary = path.join(allowedRoot, "binary.bin");
		await fs.writeFile(binary, Buffer.from([0x00]));
		const notText = await readWorkspaceTextFile(binary, options).catch(
			(caught: unknown) => caught,
		);
		expect(workspaceBrowseHttpStatus(notText)).toBe(415);
	});
});

