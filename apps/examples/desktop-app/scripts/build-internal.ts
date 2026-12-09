/**
 * Builds a release desktop bundle tagged as an internal build.
 *
 * `bun run build:internal` is the packaged counterpart of `bun run dev`:
 * - version + channel come from git (scripts/internal-version.ts) instead of a
 *   committed package.json bump, so an internal build never looks like a
 *   published release and two builds of the same commit still differ by date.
 * - config: src-tauri/tauri.internal.conf.json (product name "Cline Internal",
 *   bundle identifier bot.cline.app.internal, no updater endpoints) plus a
 *   generated layer that carries the stamped version.
 * - bundling: deb only on Linux. AppImage is skipped repo-wide because
 *   linuxdeploy corrupts the Bun-compiled CLI (see scripts/package-desktop.ts),
 *   and rpm needs rpmbuild, which is not a build dependency here.
 *
 * The stamped version reaches the running app through
 * CLINE_DESKTOP_BUILD_VERSION: `tauri build` runs `bun run build` as its
 * beforeBuildCommand, which inlines it into the sidecar bundle, so
 * get_process_context.appVersion (window title, sidebar, About) reports it.
 */

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { $ } from "bun";
import {
	INTERNAL_VERSION_ENV,
	internalVersionConfig,
	internalVersionFromRepo,
} from "./internal-version";

const APP_ROOT = path.resolve(import.meta.dir, "..");
const INTERNAL_CONFIG = "src-tauri/tauri.internal.conf.json";
const BUNDLE_ROOT = path.join(
	APP_ROOT,
	"src-tauri",
	"target",
	"release",
	"bundle",
);
const VERSION_LAYER = path.join(
	APP_ROOT,
	"src-tauri",
	"target",
	"internal",
	"version.conf.json",
);
const REUSE_FRONTEND_LAYER = path.join(
	APP_ROOT,
	"src-tauri",
	"target",
	"internal",
	"reuse-frontend.conf.json",
);

const main = async (): Promise<void> => {
	// `--reuse-frontend` re-bundles without rerunning beforeBuildCommand, i.e.
	// without rebuilding the SDK, the CLI/sidecar bundles and the Next export.
	// Only for iterating on bundle metadata (product name, metainfo, version)
	// after a full `build:internal` run - the artifacts it would reuse are only
	// as fresh as that last run.
	const reuseFrontend = process.argv.includes("--reuse-frontend");
	const passthrough = process.argv
		.slice(2)
		.filter((arg) => arg !== "--reuse-frontend");
	const bundles = passthrough.some(
		(arg) => arg === "--bundles" || arg.startsWith("--bundles="),
	)
		? []
		: process.platform === "linux"
			? ["--bundles", "deb"]
			: [];

	const version = await internalVersionFromRepo(APP_ROOT);
	mkdirSync(path.dirname(VERSION_LAYER), { recursive: true });
	writeFileSync(VERSION_LAYER, internalVersionConfig(version));
	const configLayers = [INTERNAL_CONFIG, VERSION_LAYER];
	if (reuseFrontend) {
		writeFileSync(
			REUSE_FRONTEND_LAYER,
			`${JSON.stringify({ build: { beforeBuildCommand: "" } }, null, "\t")}\n`,
		);
		configLayers.push(REUSE_FRONTEND_LAYER);
	}
	console.log(`internal build version: ${version}`);
	console.log(
		`version layer: ${path.relative(APP_ROOT, VERSION_LAYER)} (generated, gitignored)`,
	);
	if (reuseFrontend) {
		console.log(
			"reusing the existing frontend/sidecar build (beforeBuildCommand skipped)",
		);
	}

	const configArgs = configLayers.flatMap((layer) => ["--config", layer]);
	await $`bunx tauri build ${configArgs} ${bundles} ${passthrough}`
		.cwd(APP_ROOT)
		.env({ ...process.env, [INTERNAL_VERSION_ENV]: version });

	const artifacts = listBundleArtifacts();
	if (artifacts.length === 0) {
		throw new Error(`no desktop artifacts were produced under ${BUNDLE_ROOT}`);
	}
	console.log(`\nBuilt ${version} as an internal build:`);
	for (const artifact of artifacts) {
		console.log(`- ${path.relative(APP_ROOT, artifact)}`);
	}
};

const listBundleArtifacts = (): string[] => {
	const extensions = [".deb", ".rpm", ".AppImage", ".dmg", ".msi", ".exe"];
	const paths: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSafely(dir)) {
			const full = path.join(dir, String(entry.name));
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (extensions.some((extension) => full.endsWith(extension))) {
				paths.push(full);
			}
		}
	};
	walk(BUNDLE_ROOT);
	return paths;
};

/** `tauri build` may not have created the bundle dir (e.g. `--no-bundle`). */
const readdirSafely = (dir: string) => {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
};

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	});
}
