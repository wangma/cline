#!/usr/bin/env bash
#
# One-click, self-contained build of the wangma/cline fork VSIX.
#
# The script never clones or pulls the upstream repository: everything it needs
# is committed in this repo, and dependencies are pinned by the root bun.lock.
# See FORK.md for the release line and the expected environment.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

command -v bun >/dev/null 2>&1 || die "bun not found (required: 1.4.2)"
command -v node >/dev/null 2>&1 || die "node not found (required: >=22)"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node >= 22 required (found $(node --version))"

VERSION="$(node -p "require('./apps/vscode/package.json').version")"
DATE="${RELEASE_DATE:-$(date +%Y%m%d)}"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/release}"
ARTIFACT="cline-vscode-${VERSION}-${DATE}.vsix"

mkdir -p "$OUT_DIR"

log "bun install --frozen-lockfile"
bun install --frozen-lockfile

log "build SDK packages"
bun run build:sdk

NODE_FILE="apps/vscode/node_modules/better-sqlite3/build/Release/better_sqlite3.node"
[ -f "$NODE_FILE" ] ||
	die "missing $NODE_FILE (bun install postinstall did not run; see FORK.md section 3)"

log "package VSIX (check-types + lint + webview + production esbuild)"
(
	cd apps/vscode
	node scripts/marketplace-readme.mjs swap-in
	trap 'node scripts/marketplace-readme.mjs restore' EXIT
	CLINE_ENVIRONMENT="${CLINE_ENVIRONMENT:-production}" ./node_modules/.bin/vsce package \
		--no-dependencies \
		--allow-package-secrets sendgrid \
		--out "${OUT_DIR}/${ARTIFACT}"
)

log "write checksum and build info"
(
	cd "$OUT_DIR"
	sha256sum "$ARTIFACT" >"${ARTIFACT}.sha256"
)

{
	printf 'version=%s\n' "$VERSION"
	printf 'artifact=%s\n' "$ARTIFACT"
	printf 'sha256=%s\n' "$(cut -d' ' -f1 "$OUT_DIR/${ARTIFACT}.sha256")"
	printf 'commit=%s\n' "$(git -C "$REPO_ROOT" rev-parse HEAD)"
	printf 'branch=%s\n' "$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD)"
	printf 'built_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	printf 'bun=%s\n' "$(bun --version)"
	printf 'node=%s\n' "$(node --version)"
	printf 'platform=%s\n' "$(uname -sm)"
	printf 'dirty_entries=%s\n' "$(git -C "$REPO_ROOT" status --porcelain | wc -l | tr -d ' ')"
} >"$OUT_DIR/build-info.txt"

log "done"
ls -lh "$OUT_DIR/$ARTIFACT" "$OUT_DIR/$ARTIFACT.sha256" "$OUT_DIR/build-info.txt"
