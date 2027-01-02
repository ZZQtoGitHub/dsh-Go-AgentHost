#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
dest="$HOME/.local/share/repo-git-v1"
entry="$HOME/.local/bin/repo-git"
if [ -e "$dest" ] || [ -L "$dest" ] || [ -e "$entry" ] || [ -L "$entry" ]; then
    echo '已有安装或同名命令，未覆盖。请先阅读 README 中的升级说明。' >&2
    exit 1
fi
mkdir -p "$HOME/.local/bin" "$HOME/.local/share"
mkdir "$dest"
python3 -Im venv "$dest/venv"
"$dest/venv/bin/python" -Im pip --isolated install --disable-pip-version-check \
    --only-binary=:all: 'cryptography>=43'
install -m 600 repo_git.py "$dest/repo_git.py"
"$dest/venv/bin/python" -I "$dest/repo_git.py" --help >/dev/null
cat > "$dest/launcher" <<'EOF'
#!/bin/sh
set -eu
base="$HOME/.local/share/repo-git-v1"
exec "$base/venv/bin/python" -I "$base/repo_git.py" "$@"
EOF
chmod 700 "$dest/launcher"
ln -s "$dest/launcher" "$entry"
echo '安装完成。请将 ~/.local/bin 加入 PATH 并执行 repo-git --help。'
