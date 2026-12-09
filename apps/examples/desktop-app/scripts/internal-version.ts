/**
 * Version stamping for internal (dogfood) desktop builds.
 *
 * Shipped builds take their version from package.json / tauri.conf.json, which
 * maintainers bump at release time. An internal build must not rewrite those
 * files - that would dirty the checkout and collide with the release flow - so
 * the version is derived from git at build time instead:
 *
 *     0.0.51-internal.20261209.1a2b3c4.dirty
 *     └base┘         └─ date ─┘└ sha ┘└ worktree ┘
 *
 * The `-internal` prerelease tag is what webview/lib/app-channel.ts maps to the
 * "Cline Internal" product name (window title, sidebar, About view), and a
 * prerelease sorts *below* its base version, so an internal build never claims
 * to be newer than the release it was cut from.
 *
 * The same string feeds both halves of the app so they agree:
 * - the Tauri config layer written by `--out`, which scripts/build-internal.ts
 *   layers over src-tauri/tauri.internal.conf.json (bundle/deb version),
 * - the sidecar bundle, via `internalVersionDefineArgs` in
 *   scripts/build-desktop-runtime.ts, which is what get_process_context
 *   reports as appVersion.
 */

export const INTERNAL_VERSION_ENV = "CLINE_DESKTOP_BUILD_VERSION";

/** Base versions we accept: a plain X.Y.Z, optionally with its own prerelease. */
const BASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const DATE_STAMP_PATTERN = /^\d{8}$/;

/** `20261209` - UTC so a build near midnight cannot drift a day between machines. */
export function internalDateStamp(date: Date = new Date()): string {
	return [
		date.getUTCFullYear(),
		String(date.getUTCMonth() + 1).padStart(2, "0"),
		String(date.getUTCDate()).padStart(2, "0"),
	].join("");
}

export interface InternalVersionInput {
	/** package.json version of the checkout, e.g. "0.0.51". */
	baseVersion: string;
	/** YYYYMMDD stamp, see internalDateStamp. */
	date: string;
	/** Short commit sha of the tree being built. */
	commit: string;
	/** True when tracked files differ from the commit (uncommitted work). */
	dirty?: boolean;
}

/**
 * Builds `X.Y.Z-internal.<date>.<commit>[.dirty]`. The base keeps only X.Y.Z:
 * a checkout that already carries a prerelease (beta work in progress) should
 * still build an internal version, not `...-beta.1-internal...`.
 */
export function internalVersion({
	baseVersion,
	commit,
	date,
	dirty = false,
}: InternalVersionInput): string {
	const trimmedBase = baseVersion.trim();
	if (!BASE_VERSION_PATTERN.test(trimmedBase)) {
		throw new Error(
			`cannot derive an internal version from "${baseVersion}": expected a semver version like 0.0.51`,
		);
	}
	const base = trimmedBase.split(/[-+]/, 1)[0];
	if (!DATE_STAMP_PATTERN.test(date)) {
		throw new Error(
			`cannot use "${date}" as the date stamp: expected YYYYMMDD`,
		);
	}
	const shortCommit = commit
		.trim()
		.toLowerCase()
		.replace(/[^0-9a-z]/g, "");
	if (!shortCommit) {
		throw new Error(
			"cannot derive an internal version without a commit sha (pass --commit or run inside a git checkout)",
		);
	}
	const dirtySuffix = dirty ? ".dirty" : "";
	return `${base}-internal.${date}.${shortCommit}${dirtySuffix}`;
}

/**
 * `--define` argument pair that inlines the stamped version into the sidecar
 * bundle. Always emitted, inlining "" when the env var is unset, so the shipped
 * bundle can never pick up a stray runtime value; the sidecar falls back to
 * package.json's version, exactly like a published build.
 */
export function internalVersionDefineArgs(
	env: Record<string, string | undefined> = process.env,
): string[] {
	const version = env[INTERNAL_VERSION_ENV]?.trim() ?? "";
	return [
		"--define",
		`process.env.${INTERNAL_VERSION_ENV}=${JSON.stringify(version)}`,
	];
}

/**
 * Tauri config layer carrying the stamped version. Written outside the tracked
 * config files (under src-tauri/target) so building never dirties the checkout.
 */
export function internalVersionConfig(version: string): string {
	return `${JSON.stringify(
		{ $schema: "https://schema.tauri.app/config/2", version },
		null,
		"\t",
	)}\n`;
}

const runGit = async (cwd: string, args: string[]): Promise<string> => {
	const proc = Bun.spawn(["git", ...args], {
		cwd,
		stderr: "pipe",
		stdout: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(
			`git ${args.join(" ")} failed in ${cwd}: ${
				stderr.trim() || `exit ${exitCode}`
			}`,
		);
	}
	return stdout.trim();
};

/** Reads the base version, commit and worktree state of `appRoot`'s checkout. */
export async function readRepoVersionState(appRoot: string): Promise<{
	baseVersion: string;
	commit: string;
	dirty: boolean;
}> {
	const packageJson = (await Bun.file(`${appRoot}/package.json`).json()) as {
		version?: unknown;
	};
	// Tracked changes only: build output (src-tauri/bin, webview/out, target) is
	// gitignored, so it must not mark every internal build as dirty.
	const status = await runGit(appRoot, [
		"status",
		"--porcelain",
		"--untracked-files=no",
	]);
	return {
		baseVersion:
			typeof packageJson.version === "string" ? packageJson.version : "",
		commit: await runGit(appRoot, ["rev-parse", "--short=7", "HEAD"]),
		dirty: status.length > 0,
	};
}

/** Version scripts/build-internal.ts should stamp for `appRoot`. */
export async function internalVersionFromRepo(
	appRoot: string,
	date: Date = new Date(),
): Promise<string> {
	const { baseVersion, commit, dirty } = await readRepoVersionState(appRoot);
	return internalVersion({
		baseVersion,
		commit,
		dirty,
		date: internalDateStamp(date),
	});
}

const USAGE = `usage: bun run scripts/internal-version.ts [options]

Prints the version this checkout would build as an internal build.

  --out <path>       also write a Tauri config layer carrying the version
  --base <x.y.z>     override the base version (default: package.json)
  --date <yyyymmdd>  override the date stamp (default: today, UTC)
  --commit <sha>     override the commit sha (default: git rev-parse --short)
  --dirty            mark the build dirty (default: detected from git status)
  --clean            never mark the build dirty`;

const main = async (): Promise<void> => {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		console.log(USAGE);
		return;
	}

	const appRoot = `${import.meta.dir}/..`;
	const state = await readRepoVersionState(appRoot);
	const options: InternalVersionInput = {
		baseVersion: state.baseVersion,
		commit: state.commit,
		date: internalDateStamp(),
		dirty: state.dirty,
	};
	let outPath: string | undefined;

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const takeValue = (): string => {
			const value = args[index + 1];
			if (!value) {
				throw new Error(`missing value for ${arg}`);
			}
			index += 1;
			return value;
		};
		switch (arg) {
			case "--out":
				outPath = takeValue();
				break;
			case "--base":
				options.baseVersion = takeValue();
				break;
			case "--date":
				options.date = takeValue();
				break;
			case "--commit":
				options.commit = takeValue();
				break;
			case "--dirty":
				options.dirty = true;
				break;
			case "--clean":
				options.dirty = false;
				break;
			default:
				throw new Error(`unknown option ${arg}\n\n${USAGE}`);
		}
	}

	const version = internalVersion(options);
	if (outPath) {
		await Bun.write(outPath, internalVersionConfig(version));
		console.log(`wrote ${outPath}`);
	}
	console.log(version);
};

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
