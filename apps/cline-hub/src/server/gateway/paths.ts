import path from "node:path";

export function isWindowsPlatform(platform: string): boolean {
	return platform === "win32" || platform === "windows";
}

export function isWindowsStylePath(value: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

function pathLib(platform: string, sample?: string) {
	return isWindowsPlatform(platform) || (sample && isWindowsStylePath(sample))
		? path.win32
		: path.posix;
}

/**
 * Best-effort path normalisation for approval classification. This is used to
 * decide whether a command argument points inside the session workspace, not
 * for filesystem access, so it stays purely lexical.
 */
export function resolveUserPath(
	value: string,
	options: { cwd: string; homeDir: string; platform: string },
): string {
	const trimmed = value.trim().replace(/^["']|["']$/g, "");
	const lib = pathLib(options.platform, trimmed);
	let expanded = trimmed;
	if (
		expanded === "~" ||
		expanded.startsWith("~/") ||
		expanded.startsWith("~\\")
	) {
		expanded = options.homeDir + expanded.slice(1);
	}
	expanded = expanded
		.replace(/^\$HOME(?=$|[/\\])/i, options.homeDir)
		.replace(/^%USERPROFILE%(?=$|[/\\])/i, options.homeDir);
	if (lib.isAbsolute(expanded)) {
		return lib.normalize(expanded);
	}
	const base = lib.isAbsolute(options.cwd) ? options.cwd : options.homeDir;
	return lib.normalize(lib.join(base, expanded));
}

export function isPathInside(
	target: string,
	root: string,
	platform: string,
): boolean {
	if (!target || !root) return false;
	const lib = pathLib(platform, target);
	const normalizedTarget = lib
		.normalize(target)
		.replace(/[/\\]+$/, "")
		.toLowerCase();
	const normalizedRoot = lib
		.normalize(root)
		.replace(/[/\\]+$/, "")
		.toLowerCase();
	if (!normalizedRoot) return false;
	if (normalizedTarget === normalizedRoot) return true;
	const withSep = normalizedRoot.endsWith(lib.sep)
		? normalizedRoot
		: `${normalizedRoot}${lib.sep}`;
	if (isWindowsPlatform(platform)) {
		// Compare case-insensitively on Windows and accept forward slashes.
		const t = normalizedTarget.replace(/\//g, "\\");
		const r = withSep.replace(/\//g, "\\");
		return t.startsWith(r);
	}
	return normalizedTarget.startsWith(withSep);
}

export function hasPathTraversal(value: string): boolean {
	return /(^|[/\\])\.\.([/\\]|$)/.test(value);
}

/** True when an argument looks like a filesystem path rather than a flag/word. */
export function looksLikePathArgument(value: string): boolean {
	if (!value) return false;
	if (value.startsWith("-")) return false;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
	if (value.includes("/") || value.includes("\\")) return true;
	if (value === "." || value === ".." || value.startsWith("~")) return true;
	if (/^[A-Za-z]:/.test(value)) return true;
	return /\.[A-Za-z0-9]{1,8}$/.test(value);
}

export function isDevicePath(
	value: string,
	options: { platform: string; homeDir: string; cwd: string },
): boolean {
	const resolved = resolveUserPath(value, options).toLowerCase();
	if (isWindowsPlatform(options.platform) || isWindowsStylePath(resolved)) {
		return /^(\\\\\.\\|\\\\)?(physicaldrive\d+|globalroot)/.test(resolved);
	}
	return resolved.startsWith("/dev/");
}

export function isCatastrophicPath(
	value: string,
	options: { platform: string; homeDir: string; cwd: string; workspaceRoot: string },
): boolean {
	const resolved = resolveUserPath(value, options).toLowerCase();
	const root = options.workspaceRoot.toLowerCase();
	const posix = resolved.replace(/\\/g, "/");
	if (
		posix === "/" ||
		posix === "/*" ||
		posix === "/." ||
		posix === "/*.*" ||
		posix === "/.."
	) {
		return true;
	}
	const protectedRoots = [
		"/etc",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib64",
		"/boot",
		"/dev",
		"/proc",
		"/sys",
		"/root",
		"/opt",
		"/var",
		"/home",
		"/users",
	];
	for (const protectedRoot of protectedRoots) {
		if (posix === protectedRoot || posix === `${protectedRoot}/*`) {
			return true;
		}
	}
	const home = options.homeDir.toLowerCase().replace(/\\/g, "/");
	if (home && (posix === home || posix === `${home}/*`)) return true;
	if (/^[a-z]:\/?$/.test(posix)) return true;
	if (
		posix === "c:/windows" ||
		posix.startsWith("c:/windows/") ||
		posix === "c:/program files" ||
		posix.startsWith("c:/program files/") ||
		posix === "c:/program files (x86)" ||
		posix.startsWith("c:/program files (x86)/") ||
		posix === "c:/users" ||
		posix.startsWith("c:/users/")
	) {
		// Operations on a user profile directory can still be workspace-scoped
		// on Windows, so only the top-level profile dirs are catastrophic.
		return posix === "c:/windows" || posix === "c:/users";
	}
	if (root && posix === root.replace(/\\/g, "/")) return false;
	return false;
}
