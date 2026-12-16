#!/usr/bin/env bash
# Build the plugin and install it into an Obsidian vault on this computer.
#
#   ./scripts/install.sh              # the only vault, or the list to choose from
#   ./scripts/install.sh ~/Notes      # a given vault
#
# Copies main.js, manifest.json and styles.css into <vault>/.obsidian/plugins/mindgraph/
# and turns the plugin on in <vault>/.obsidian/community-plugins.json. Restart Obsidian
# (or reload it with Ctrl+R) afterwards. Running it again updates the plugin in place.
set -euo pipefail
cd "$(dirname "$0")/.."

if ! command -v npm >/dev/null; then
  echo "npm not found. Install Node.js 20 or later first, for example:"
  echo "  mise use -g node@22      (Omarchy ships mise)"
  echo "  sudo pacman -S nodejs npm"
  exit 1
fi

configs=(
  "$HOME/.config/obsidian/obsidian.json"
  "$HOME/.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json"
  "$HOME/Library/Application Support/obsidian/obsidian.json"
)

vault="${1:-}"
if [[ -z "$vault" ]]; then
  mapfile -t vaults < <(
    for c in "${configs[@]}"; do
      [[ -f "$c" ]] && node -e '
        const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).vaults ?? {};
        for (const x of Object.values(v)) if (x && x.path) console.log(x.path);
      ' "$c"
    done | sort -u
  )
  if (( ${#vaults[@]} == 0 )); then
    echo "No Obsidian vault found. Open your vault in Obsidian once, or pass its folder:"
    echo "  ./scripts/install.sh /path/to/vault"
    exit 1
  fi
  if (( ${#vaults[@]} > 1 )); then
    echo "Several vaults found. Run again with the one to install into:"
    printf '  ./scripts/install.sh %q\n' "${vaults[@]}"
    exit 1
  fi
  vault="${vaults[0]}"
fi

vault="${vault%/}"
if [[ ! -d "$vault/.obsidian" ]]; then
  echo "$vault is not an Obsidian vault (no .obsidian folder). Open it in Obsidian once first."
  exit 1
fi

echo "Building…"
npm ci --no-audit --no-fund --loglevel=error
npm run build --silent

dest="$vault/.obsidian/plugins/mindgraph"
mkdir -p "$dest"
cp main.js manifest.json styles.css "$dest/"

# Turn it on: Obsidian reads this list at start.
node -e '
  const fs = require("fs"), f = process.argv[1];
  let list = [];
  try { list = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  if (!Array.isArray(list)) list = [];
  if (!list.includes("mindgraph")) list.push("mindgraph");
  fs.writeFileSync(f, JSON.stringify(list, null, 2));
' "$vault/.obsidian/community-plugins.json"

version=$(node -p 'require("./manifest.json").version')
echo "Installed MindGraph $version into $vault"
echo "Next: restart Obsidian (or press Ctrl+R in it). If Settings → Community plugins shows"
echo "Restricted mode, turn it off; MindGraph is then listed and on."
