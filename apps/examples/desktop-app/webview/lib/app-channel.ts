/**
 * Release-channel detection for the desktop app.
 *
 * Beta builds are cut from the desktop-experimental branch with prerelease
 * versions (e.g. 0.0.14-beta.1), so the version string is the single source
 * of truth for the channel: it is baked into package.json/tauri.conf.json at
 * build time and reported by the sidecar's get_process_context, which works
 * in both the Tauri shell and web dev mode (where no Tauri API exists).
 * See apps/examples/desktop-app/EXPERIMENTAL.md for the channel model.
 *
 * Internal (dogfood) builds use a different prerelease tag, e.g.
 * 0.0.51-internal.20261209.1a2b3c4, derived from git at build time by
 * scripts/internal-version.ts. They are never published: build-internal.ts
 * layers src-tauri/tauri.internal.conf.json over the base config, which gives
 * them a separate bundle identifier (side-by-side installs) and no updater
 * endpoints (they never receive a published release).
 */

export const STABLE_PRODUCT_NAME = "Cline";
export const BETA_PRODUCT_NAME = "Cline Beta";
export const INTERNAL_PRODUCT_NAME = "Cline Internal";

export function isBetaVersion(version: string | null | undefined): boolean {
	return typeof version === "string" && version.includes("-beta");
}

/** Internal builds are tagged `-internal.<yyyymmdd>.<commit>` (scripts/internal-version.ts). */
export function isInternalVersion(version: string | null | undefined): boolean {
	return typeof version === "string" && version.includes("-internal");
}

export function productNameForVersion(
	version: string | null | undefined,
): string {
	if (isBetaVersion(version)) {
		return BETA_PRODUCT_NAME;
	}
	if (isInternalVersion(version)) {
		return INTERNAL_PRODUCT_NAME;
	}
	return STABLE_PRODUCT_NAME;
}
