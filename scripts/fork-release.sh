#!/usr/bin/env bash
#
# Build the fork VSIX, create the annotated release tag, and optionally push
# the release-line branch and the tag. Pushing the tag triggers
# .github/workflows/fork-release.yml, which publishes the GitHub Release.
#
# Usage:
#   bash scripts/fork-release.sh          # build + create tag locally
#   bash scripts/fork-release.sh --push   # build + tag + push branch and tag
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

PUSH=0
for arg in "$@"; do
	case "$arg" in
	--push) PUSH=1 ;;
	-h | --help)
		cat <<'EOF'
Usage:
  bash scripts/fork-release.sh          # build + create tag locally
  bash scripts/fork-release.sh --push   # build + tag + push branch and tag
EOF
		exit 0
		;;
	*) die "unknown argument: $arg" ;;
	esac
done

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != "internal-build" ]; then
	printf 'WARN: the release line is internal-build (current branch: %s)\n' "$BRANCH" >&2
fi

[ -z "$(git status --porcelain)" ] || die "working tree is dirty; commit or stash first"

VERSION="$(node -p "require('./apps/vscode/package.json').version")"
DATE="${RELEASE_DATE:-$(date +%Y%m%d)}"
TAG="cline-vscode-${VERSION}-${DATE}"

if git show-ref --verify --quiet "refs/tags/$TAG"; then
	die "tag $TAG already exists"
fi

bash scripts/fork-build.sh

git tag -a "$TAG" -m "cline VS Code extension ${VERSION} (${DATE})"
printf '\ncreated annotated tag %s at %s\n' "$TAG" "$(git rev-parse --short HEAD)"

if [ "$PUSH" -eq 1 ]; then
	git push origin "$BRANCH"
	git push origin "$TAG"
	printf '\npushed %s and %s; the fork-release workflow will publish the GitHub Release\n' "$BRANCH" "$TAG"
else
	printf '\ndry run; to publish run:\n  git push origin %s\n  git push origin %s\n' "$BRANCH" "$TAG"
fi
