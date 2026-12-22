#!/data/data/com.termux/files/usr/bin/bash
# Installe le serveur Claude de « Pia pia pia! » dans Termux, à côté de Claude Code (Ubuntu).
# À relancer pour le mettre à jour : ta clé d'appareil est gardée.
set -euo pipefail

SOURCE="${PIA_SOURCE:-https://raw.githubusercontent.com/Hasina3159/pia-pia-pia/main/serveur-claude/serveur.mjs}"
DISTRO="${PIA_DISTRO:-ubuntu}"

command -v proot-distro >/dev/null || { echo "Il manque proot-distro : pkg install proot-distro"; exit 1; }
proot-distro login "$DISTRO" -- true || { echo "Ubuntu n'est pas installé : proot-distro install ubuntu"; exit 1; }

echo "1/3  Node…"
proot-distro login "$DISTRO" -- bash -c '
  set -e
  if ! command -v node >/dev/null || ! command -v curl >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends nodejs curl ca-certificates >/dev/null
  fi
  v=$(node -p "process.versions.node.split(\".\")[0]")
  [ "$v" -ge 18 ] || { echo "Node $v est trop ancien : il faut la version 18 ou plus."; exit 1; }
'

echo "2/3  Le serveur…"
proot-distro login "$DISTRO" -- bash -c '
  set -e
  mkdir -p ~/.pia-pia-pia
  curl -fsSL "$1" -o ~/.pia-pia-pia/serveur.neuf
  grep -q "Serveur Claude de" ~/.pia-pia-pia/serveur.neuf
  mv ~/.pia-pia-pia/serveur.neuf ~/.pia-pia-pia/serveur.mjs
' _ "$SOURCE"

echo "3/3  La commande « pia »…"
cat > "$PREFIX/bin/pia" <<FIN
#!/data/data/com.termux/files/usr/bin/bash
# Garde le téléphone éveillé pour Termux pendant la partie, et le relâche à la fin.
termux-wake-lock 2>/dev/null || true
trap 'termux-wake-unlock 2>/dev/null || true' EXIT
proot-distro login "$DISTRO" -- bash -c 'exec node ~/.pia-pia-pia/serveur.mjs'
FIN
chmod +x "$PREFIX/bin/pia"

echo
echo "C'est prêt. Pour jouer avec Claude, tape :  pia"
