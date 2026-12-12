#!/usr/bin/env bash
#
# One-click build of standalone Cline CLI binaries for the wangma/cline fork.
#
# The CLI is a second release line: its version comes from apps/cli/package.json,
# and its tags are named cline-cli-<os>-<arch>-<version>-<YYYYMMDD>. Like the
# VSIX build, this script never clones or pulls the upstream repository; the
# dependency set is pinned by the root bun.lock.
#
# Usage:
#   bash scripts/fork-build-cli.sh                   # host platform only
#   bash scripts/fork-build-cli.sh --all             # cross-compile all six targets
#   bash scripts/fork-build-cli.sh --skip-install    # reuse node_modules as-is
#   bash scripts/fork-build-cli.sh --skip-sdk-build  # reuse the existing SDK dist/
#
# See FORK.md for the release line and the expected environment.
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

ALL=0
SKIP_INSTALL=0
SKIP_SDK_BUILD=0
for arg in "$@"; do
	case "$arg" in
	--all) ALL=1 ;;
	--skip-install) SKIP_INSTALL=1 ;;
	--skip-sdk-build) SKIP_SDK_BUILD=1 ;;
	-h | --help)
		cat <<'EOF'
Usage:
  bash scripts/fork-build-cli.sh                   # host platform only
  bash scripts/fork-build-cli.sh --all             # cross-compile all six targets
  bash scripts/fork-build-cli.sh --skip-install    # reuse node_modules as-is
  bash scripts/fork-build-cli.sh --skip-sdk-build  # reuse the existing SDK dist/
EOF
		exit 0
		;;
	*) die "unknown argument: $arg" ;;
	esac
done

command -v bun >/dev/null 2>&1 || die "bun not found (required: 1.4.2)"
command -v node >/dev/null 2>&1 || die "node not found (required: >=22)"

VERSION="$(node -p "require('./apps/cli/package.json').version")"
DATE="${RELEASE_DATE:-$(date +%Y%m%d)}"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/release}"
mkdir -p "$OUT_DIR"

if [ "$SKIP_INSTALL" -eq 0 ]; then
	log "bun install --frozen-lockfile"
	bun install --frozen-lockfile
fi

BUILD_ARGS=()
if [ "$ALL" -eq 1 ]; then
	log "build CLI binaries for all targets (linux/darwin/win32 x64+arm64)"
	# Cross-compilation needs the OpenTUI native package variants for every
	# target; build.ts refuses to run without them.
	BUILD_ARGS+=(--install-native-variants)
else
	log "build CLI binary for the host platform"
	BUILD_ARGS+=(--single)
fi
if [ "$SKIP_SDK_BUILD" -eq 1 ]; then
	BUILD_ARGS+=(--skip-sdk-build)
fi

# build.ts resolves its own directory and chdirs into apps/cli, so it can be
# invoked from the repo root. It builds the SDK itself unless --skip-sdk-build.
bun apps/cli/script/build.ts "${BUILD_ARGS[@]}"

log "collect artifacts"
ARTIFACTS=()
TARGETS=()
shopt -s nullglob
for binary in "$REPO_ROOT"/apps/cli/dist/cli-*/bin/cline "$REPO_ROOT"/apps/cli/dist/cli-*/bin/cline.exe; do
	[ -f "$binary" ] || continue
	# apps/cli/dist/cli-windows-x64/bin/cline.exe -> windows-x64
	dir_name="$(basename "$(dirname "$(dirname "$binary")")")"
	target="${dir_name#cli-}"
	suffix=""
	case "$binary" in
	*.exe) suffix=".exe" ;;
	esac
	name="cline-cli-${target}-${VERSION}-${DATE}${suffix}"
	install -m 0755 "$binary" "$OUT_DIR/$name"
	(
		cd "$OUT_DIR"
		sha256sum "$name" >"$name.sha256"
	)
	ARTIFACTS+=("$name")
	TARGETS+=("$target")
done

[ "${#ARTIFACTS[@]}" -gt 0 ] || die "no CLI binaries under apps/cli/dist (did the build fail?)"

log "write build info"
{
	printf 'version=%s\n' "$VERSION"
	printf 'built_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	printf 'commit=%s\n' "$(git rev-parse HEAD)"
	printf 'branch=%s\n' "$(git rev-parse --abbrev-ref HEAD)"
	printf 'dirty_entries=%s\n' "$(git status --porcelain | wc -l | tr -d ' ')"
	printf 'bun=%s\n' "$(bun --version)"
	printf 'platform=%s\n' "$(uname -sm)"
	if [ "$ALL" -eq 1 ]; then
		printf 'smoke_tested=host target only (cross-built targets are untested)\n'
	else
		printf 'smoke_tested=host target\n'
	fi
	for i in "${!ARTIFACTS[@]}"; do
		printf 'artifact=%s sha256=%s bytes=%s\n' \
			"${ARTIFACTS[$i]}" \
			"$(cut -d' ' -f1 "$OUT_DIR/${ARTIFACTS[$i]}.sha256")" \
			"$(wc -c <"$OUT_DIR/${ARTIFACTS[$i]}" | tr -d ' ')"
	done
} >"$OUT_DIR/build-info-cli.txt"

log "done"
ls -lh "$OUT_DIR"/cline-cli-*"$VERSION-$DATE"* "$OUT_DIR/build-info-cli.txt"

printf '\nNext step: one release per target. --latest=false keeps the VS Code\n'
printf 'extension release as the repository "latest".\n'
for i in "${!ARTIFACTS[@]}"; do
	artifact="${ARTIFACTS[$i]}"
	target="${TARGETS[$i]}"
	tag="cline-cli-${target}-${VERSION}-${DATE}"
	printf '\n  git tag -a %s -m "Cline CLI %s for %s - standalone executable built from wangma/cline internal-build"\n' \
		"$tag" "$VERSION" "$target"
	printf '  git push origin %s\n' "$tag"
	printf '  GH_TOKEN=<token> gh release create %s %s %s \\\n    --title "Cline CLI %s (%s, standalone)" --notes-file %s --latest=false\n' \
		"$tag" "$OUT_DIR/$artifact" "$OUT_DIR/${artifact}.sha256" "$VERSION" "$target" "$OUT_DIR/build-info-cli.txt"
done
