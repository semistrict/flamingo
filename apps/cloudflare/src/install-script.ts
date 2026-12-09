export const CLI_RELEASE_REPO = "semistrict/flamingo";
export const CLI_DEFAULT_TAG = "cli-latest";

export function renderInstallScript(origin: string): string {
  const serverUrl = origin.replace(/\/+$/, "");
  return `#!/bin/sh
set -eu

REPO="\${FLAMINGO_CLI_REPO:-${CLI_RELEASE_REPO}}"
TAG="\${FLAMINGO_CLI_TAG:-${CLI_DEFAULT_TAG}}"
INSTALL_DIR="\${FLAMINGO_INSTALL_DIR:-\$HOME/.local/bin}"
SERVER_URL="\${FLAMINGO_URL:-${serverUrl}}"

OS_RAW="\$(uname -s)"
ARCH_RAW="\$(uname -m)"

case "\$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux) OS="linux" ;;
  *)
    echo "Unsupported OS: \$OS_RAW. Download directly from https://github.com/\${REPO}/releases/tag/\${TAG}" >&2
    exit 1
    ;;
esac

case "\$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
  *)
    echo "Unsupported architecture: \$ARCH_RAW. Download directly from https://github.com/\${REPO}/releases/tag/\${TAG}" >&2
    exit 1
    ;;
esac

LIBC=""
if [ "\$OS" = "linux" ] && [ "\$ARCH" = "x64" ]; then
  if (ldd --version 2>&1 | grep -qi musl) || ls /lib/ld-musl-* >/dev/null 2>&1; then
    LIBC="-musl"
  fi
fi

ASSET="flamingo-\${OS}-\${ARCH}\${LIBC}"
BASE_URL="https://github.com/\${REPO}/releases/download/\${TAG}"
BIN_URL="\${BASE_URL}/\${ASSET}"
SUMS_URL="\${BASE_URL}/SHA256SUMS.txt"

TMP_DIR="\$(mktemp -d)"
trap 'rm -rf "\$TMP_DIR"' EXIT

echo "Downloading \${ASSET} from \${BIN_URL}..." >&2
curl -fsSL "\$BIN_URL" -o "\${TMP_DIR}/\${ASSET}"

if curl -fsSL "\$SUMS_URL" -o "\${TMP_DIR}/SHA256SUMS.txt" 2>/dev/null; then
  EXPECTED="\$(awk -v f="\$ASSET" '\$2 == f || \$2 == ("*" f) { print \$1; exit }' "\${TMP_DIR}/SHA256SUMS.txt")"
  if [ -n "\$EXPECTED" ]; then
    ACTUAL=""
    if command -v sha256sum >/dev/null 2>&1; then
      ACTUAL="\$(sha256sum "\${TMP_DIR}/\${ASSET}" | awk '{ print \$1 }')"
    elif command -v shasum >/dev/null 2>&1; then
      ACTUAL="\$(shasum -a 256 "\${TMP_DIR}/\${ASSET}" | awk '{ print \$1 }')"
    fi
    if [ -n "\$ACTUAL" ] && [ "\$ACTUAL" != "\$EXPECTED" ]; then
      echo "Checksum mismatch for \${ASSET}: expected \${EXPECTED}, got \${ACTUAL}" >&2
      exit 1
    fi
  fi
fi

mkdir -p "\$INSTALL_DIR"
chmod +x "\${TMP_DIR}/\${ASSET}"
mv "\${TMP_DIR}/\${ASSET}" "\${INSTALL_DIR}/flamingo"

echo "Installed flamingo to \${INSTALL_DIR}/flamingo" >&2
case ":\${PATH:-}:" in
  *":\${INSTALL_DIR}:"*) ;;
  *)
    echo "Add \${INSTALL_DIR} to your PATH, or run \${INSTALL_DIR}/flamingo directly." >&2
    ;;
esac
echo "Next: flamingo login --temporary --server \${SERVER_URL}" >&2
`;
}
