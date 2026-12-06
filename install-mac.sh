#!/usr/bin/env bash
# CompanyAI one-line installer for Mac (and Linux):
#
#   curl -fsSL https://raw.githubusercontent.com/domminc/companyai/claude/agent-hiring-meeting-engine-dd62tj/install-mac.sh | bash
#
# Installs into ~/CompanyAI, brings its own Node.js when the Mac has none (no admin password),
# builds the app, puts a "CompanyAI" launcher on the Desktop and starts it. Files fetched with
# curl aren't quarantined by Gatekeeper, so nothing gets blocked. Run it again to update; the
# company data in ~/CompanyAI/data is kept.
set -euo pipefail

BRANCH="claude/agent-hiring-meeting-engine-dd62tj"
ZIP_URL="https://github.com/domminc/companyai/archive/refs/heads/${BRANCH}.zip"
HOME_DIR="${COMPANYAI_HOME:-$HOME/CompanyAI}"
APP="$HOME_DIR/app"
NODE_DIR="$HOME_DIR/node"
NODE_MAJOR=22

say() { printf '\n \033[1m%s\033[0m\n' "$*"; }
die() {
  printf '\n 문제가 생겼습니다: %s\n 이 창의 내용을 복사해서 알려 주세요.\n\n' "$*" >&2
  exit 1
}

os=$(uname -s)
arch=$(uname -m)
case "$os-$arch" in
  Darwin-arm64) node_platform="darwin-arm64" ;;
  Darwin-x86_64) node_platform="darwin-x64" ;;
  Linux-x86_64) node_platform="linux-x64" ;;
  Linux-aarch64 | Linux-arm64) node_platform="linux-arm64" ;;
  *) die "지원하지 않는 컴퓨터입니다 ($os $arch)" ;;
esac

sha256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'; }

mkdir -p "$HOME_DIR" "$HOME_DIR/data"

# 1. Node.js: use the Mac's own if it is new enough, otherwise a private copy in ~/CompanyAI/node.
have_node() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge "$NODE_MAJOR" ]; }
if [ -x "$NODE_DIR/bin/node" ]; then
  export PATH="$NODE_DIR/bin:$PATH"
fi
if [ "${COMPANYAI_PORTABLE_NODE:-}" = "1" ] || ! have_node; then
  say "[1/4] Node.js 를 준비합니다 (관리자 암호 없이 ~/CompanyAI 안에만 설치)..."
  base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  sums=$(curl -fsSL "$base/SHASUMS256.txt") || die "Node.js 목록을 받지 못했습니다 (인터넷 연결 확인)"
  line=$(printf '%s\n' "$sums" | grep " node-v[0-9.]*-${node_platform}.tar.gz$" | head -1)
  [ -n "$line" ] || die "Node.js 파일을 찾지 못했습니다 ($node_platform)"
  expected=${line%% *}
  file=${line##* }
  tmp=$(mktemp -d)
  curl -fL --progress-bar -o "$tmp/$file" "$base/$file" || die "Node.js 를 받지 못했습니다"
  [ "$(sha256 "$tmp/$file")" = "$expected" ] || die "받은 Node.js 파일이 손상되었습니다. 다시 실행해 주세요"
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xzf "$tmp/$file" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp"
  export PATH="$NODE_DIR/bin:$PATH"
else
  say "[1/4] Node.js $(node -v) 가 이미 있습니다."
fi

NODE_BIN_DIR=$(dirname "$(command -v node)")

# 2. The app itself: latest code, replacing the old copy but never the data.
say "[2/4] CompanyAI 를 받습니다..."
tmp=$(mktemp -d)
curl -fL --progress-bar -o "$tmp/app.zip" "$ZIP_URL" || die "코드를 받지 못했습니다"
unzip -q "$tmp/app.zip" -d "$tmp"
src=$(find "$tmp" -mindepth 1 -maxdepth 1 -type d -name 'companyai-*' | head -1)
[ -n "$src" ] || die "받은 파일에 앱이 없습니다"
# Keep installed packages across updates so the second run is quick.
[ -d "$APP/node_modules" ] && mv "$APP/node_modules" "$src/node_modules"
rm -rf "$APP"
mv "$src" "$APP"
rm -rf "$tmp"

# 3. Packages and the screens.
say "[3/4] 필요한 파일을 설치하고 화면을 만듭니다 (처음에는 몇 분 걸립니다)..."
cd "$APP"
npm install --no-audit --no-fund --loglevel=error --update-notifier=false || die "npm install 실패"
if ! npm run build >"$HOME_DIR/build.log" 2>&1; then
  tail -30 "$HOME_DIR/build.log"
  die "화면 만들기 실패"
fi

# 4. A launcher made here rather than downloaded, so Gatekeeper lets it open with a double-click.
launcher_body() {
  # Paths are fixed at install time; the rest is written literally. launchd starts jobs with a
  # bare PATH, so the Node.js found at install time (and the usual Homebrew spots) go first.
  cat <<EOF
#!/usr/bin/env bash
# CompanyAI 시작 (설치 프로그램이 만든 파일)
export PATH="$NODE_BIN_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export COMPANYAI_DATA="$HOME_DIR/data/company.json"
export COMPANYAI_LAUNCHER="$HOME_DIR/CompanyAI.command"
PORT_FILE="$HOME_DIR/port"
cd "$APP" || exit 1
EOF
  cat <<'LAUNCHER'

# Auto-start at login sets COMPANYAI_NO_BROWSER so the office doesn't pop open on every login.
open_url() { [ -n "${COMPANYAI_NO_BROWSER:-}" ] && return 0; open "$1" 2>/dev/null || xdg-open "$1" >/dev/null 2>&1; }
in_use() { lsof -ti "tcp:$1" -sTCP:LISTEN >/dev/null 2>&1; }
# Another program (another AI server, say) may already sit on the port; only ours answers this.
is_ours() { curl -fs --max-time 2 "http://localhost:$1/api/health" 2>/dev/null | grep -q '"companyai"'; }

port=$(cat "$PORT_FILE" 2>/dev/null || echo 8787)
if in_use "$port"; then
  if is_ours "$port"; then
    echo " 이미 켜져 있습니다. 브라우저를 엽니다: http://localhost:$port"
    open_url "http://localhost:$port"
    exit 0
  fi
  echo " ${port}번은 다른 프로그램이 쓰고 있어서 빈 번호를 찾습니다..."
  for p in $(seq 8788 8899); do
    if ! in_use "$p"; then port=$p; break; fi
  done
fi
echo "$port" >"$PORT_FILE"
export PORT="$port"

echo
echo " CompanyAI 를 켭니다. 잠시 후 브라우저가 열립니다: http://localhost:$port"
echo " 끝내려면 이 창을 닫으세요."
(for _ in $(seq 1 60); do sleep 1; is_ours "$port" && break; done; open_url "http://localhost:$port") &
exec npm start
LAUNCHER
}
launcher="$HOME_DIR/CompanyAI.command"
launcher_body >"$launcher"
chmod +x "$launcher"
if [ -d "$HOME/Desktop" ]; then
  cp "$launcher" "$HOME/Desktop/CompanyAI.command"
  chmod +x "$HOME/Desktop/CompanyAI.command"
  where="바탕화면의 CompanyAI.command"
else
  where="$launcher"
fi

# Double-click helpers, written here (not downloaded) so Gatekeeper opens them: no more pasting commands.
RAW="https://raw.githubusercontent.com/domminc/companyai/${BRANCH}"
helper() { # helper "<file name>" "<what it says>" "<script name in the repo>"
  local dir file
  for dir in "$HOME_DIR" "$HOME/Desktop"; do
    [ -d "$dir" ] || continue
    file="$dir/$1"
    cat >"$file" <<HELPER
#!/usr/bin/env bash
# $2 (설치 프로그램이 만든 파일 - 더블클릭하면 실행됩니다)
echo
echo " $2"
echo
curl -fsSL "$RAW/$3" | bash
echo
read -r -p " 끝났습니다. 엔터를 누르면 이 창을 닫습니다. " _
HELPER
    chmod +x "$file"
  done
}
helper "CompanyAI 업데이트.command" "CompanyAI 를 최신 버전으로 업데이트합니다." "install-mac.sh"
helper "CompanyAI Hermes 설치.command" "Hermes 를 설치하고 CompanyAI 에 연결할 준비를 합니다." "install-hermes-mac.sh"

# Claude Code: the employees work through it, on the owner's Claude subscription (no API bill).
find_claude() {
  if command -v claude >/dev/null 2>&1; then command -v claude; return 0; fi
  local p
  for p in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
    [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}
if [ "${COMPANYAI_SKIP_CLAUDE_CODE:-}" != "1" ]; then
  if CLAUDE=$(find_claude); then
    say "[+] Claude Code 가 이미 있습니다: $CLAUDE"
  else
    say "[+] Claude Code 를 설치합니다 (직원들이 Claude 구독으로 일하게 됩니다)..."
    if curl -fsSL https://claude.ai/install.sh | bash; then
      CLAUDE=$(find_claude) || CLAUDE=""
    else
      CLAUDE=""
    fi
    [ -n "$CLAUDE" ] || echo "  Claude Code 설치에 실패했습니다. 앱은 데모 모드로 켜지며, 나중에 이 명령을 다시 실행하면 됩니다."
  fi
  if [ -n "${CLAUDE:-}" ]; then
    if env -u ANTHROPIC_API_KEY "$CLAUDE" auth status 2>/dev/null | grep -q '"loggedIn": *true'; then
      echo "  Claude 계정에 로그인되어 있습니다."
    elif (: </dev/tty) 2>/dev/null; then
      echo "  Claude 계정으로 로그인합니다. 브라우저가 열리면 '허용'을 눌러 주세요."
      env -u ANTHROPIC_API_KEY "$CLAUDE" auth login </dev/tty || echo "  로그인을 마치지 못했습니다. 나중에 터미널에서 'claude auth login' 을 실행해 주세요."
    else
      echo "  나중에 터미널에서 'claude auth login' 을 실행해 Claude 계정으로 로그인해 주세요."
    fi
    # Figma: registered and signed in here, in a real terminal, where the sign-in is most reliable.
    if ! (cd "$HOME" && env -u ANTHROPIC_API_KEY "$CLAUDE" mcp get figma >/dev/null 2>&1); then
      (cd "$HOME" && env -u ANTHROPIC_API_KEY "$CLAUDE" mcp add --scope user --transport http figma https://mcp.figma.com/mcp >/dev/null 2>&1) || true
    fi
    if (cd "$HOME" && env -u ANTHROPIC_API_KEY "$CLAUDE" mcp list 2>/dev/null | grep -i '^figma:' | grep -qi 'needs auth'); then
      if [ "${COMPANYAI_SKIP_FIGMA:-}" != "1" ] && (: </dev/tty) 2>/dev/null; then
        answer=""
        read -r -p " 피그마도 지금 연결할까요? 직원이 피그마에 직접 그릴 수 있게 됩니다. [Y/n] " answer </dev/tty || true
        case "${answer:-y}" in
          [nN]*) echo "  건너뜁니다. 나중에 앱의 설정 ⚙ → 피그마 연결에서 할 수 있습니다." ;;
          *)
            echo "  브라우저가 열리면 피그마에 로그인하고 '허용'을 눌러 주세요."
            (cd "$HOME" && env -u ANTHROPIC_API_KEY "$CLAUDE" mcp login figma </dev/tty) || echo "  피그마 연결을 마치지 못했습니다. 나중에 앱의 설정 ⚙ → 피그마 연결에서 다시 해 주세요."
            ;;
        esac
      fi
    fi
  fi
fi

say "[4/4] 설치 완료! 지금 켭니다."
echo "  다음부터는 ${where} 를 더블클릭하면 됩니다."
echo "  업데이트할 때는 바탕화면의 'CompanyAI 업데이트.command' 를 더블클릭하세요 (회사 데이터는 그대로 남습니다)."
echo "  Hermes 가 필요하면 'CompanyAI Hermes 설치.command' 를 더블클릭하세요."
[ "${COMPANYAI_NO_START:-}" = "1" ] && exit 0
exec bash "$launcher"
