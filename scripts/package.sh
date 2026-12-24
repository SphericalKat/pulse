#!/usr/bin/env bash
set -euo pipefail

VERSION="${1:-0.1.0}"
TARGET="${2:-}"

if [ -z "$TARGET" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) TARGET="macos-arm64" ;;
    Linux-x86_64) TARGET="linux-x86_64" ;;
    Linux-aarch64|Linux-arm64) TARGET="linux-arm64" ;;
    *)
      echo "usage: scripts/package.sh VERSION TARGET" >&2
      echo "TARGET is one of: macos-arm64, linux-x86_64, linux-arm64" >&2
      exit 1
      ;;
  esac
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

mkdir -p dist
blood build pulse.main -o dist/pulse

ARCHIVE="dist/pulse-${VERSION}-${TARGET}.tar.gz"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
cp dist/pulse README.md LICENSE "$STAGE/"
COPYFILE_DISABLE=1 tar -czf "$ARCHIVE" -C "$STAGE" pulse README.md LICENSE

if command -v sha256sum >/dev/null 2>&1; then
  (cd dist && sha256sum "$(basename "$ARCHIVE")") > "${ARCHIVE}.sha256"
else
  (cd dist && shasum -a 256 "$(basename "$ARCHIVE")") > "${ARCHIVE}.sha256"
fi

echo "packaged $ARCHIVE"
cat "${ARCHIVE}.sha256"
