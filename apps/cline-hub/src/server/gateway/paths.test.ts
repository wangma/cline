import { describe, expect, it } from "vitest";
import {
	hasPathTraversal,
	isCatastrophicPath,
	isDevicePath,
	isPathInside,
	isWindowsStylePath,
	resolveUserPath,
} from "./paths";

const posixContext = {
	platform: "linux",
	homeDir: "/home/dev",
	cwd: "/workspace/project",
	workspaceRoot: "/workspace/project",
};

describe("gateway path helpers", () => {
	it("expands ~ and relative paths against cwd", () => {
		expect(resolveUserPath("~", posixContext)).toBe("/home/dev");
		expect(resolveUserPath("~/notes.txt", posixContext)).toBe(
			"/home/dev/notes.txt",
		);
		expect(resolveUserPath("src/index.ts", posixContext)).toBe(
			"/workspace/project/src/index.ts",
		);
	});

	it("checks containment lexically", () => {
		expect(isPathInside("/workspace/project", "/workspace/project", "linux")).toBe(
			true,
		);
		expect(isPathInside("/workspace/project/src/a.ts", "/workspace/project", "linux")).toBe(
			true,
		);
		expect(isPathInside("/workspace/project2/a", "/workspace/project", "linux")).toBe(
			false,
		);
	});

	it("detects traversal segments", () => {
		expect(hasPathTraversal("../secret")).toBe(true);
		expect(hasPathTraversal("a/../../b")).toBe(true);
		expect(hasPathTraversal("src/..hidden")).toBe(false);
	});

	it("detects device paths", () => {
		expect(isDevicePath("/dev/sda", posixContext)).toBe(true);
		expect(isDevicePath("src/a.ts", posixContext)).toBe(false);
	});

	it("flags catastrophic targets", () => {
		expect(isCatastrophicPath("/", posixContext)).toBe(true);
		expect(isCatastrophicPath("/etc", posixContext)).toBe(true);
		expect(isCatastrophicPath("~", posixContext)).toBe(true);
		expect(isCatastrophicPath("build", posixContext)).toBe(false);
	});

	it("recognizes windows-style paths", () => {
		expect(isWindowsStylePath("C:\\Users\\dev")).toBe(true);
		expect(isWindowsStylePath("/home/dev")).toBe(false);
	});
});
