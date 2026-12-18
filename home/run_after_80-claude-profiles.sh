#!/bin/bash
# ~/.claude-profiles/<name>/配下の追加Claudeプロファイルへ正本(~/.claude)の共通資産を同期する。
# プロファイルが無ければ何もしない。
set -euo pipefail

exec "$HOME/.local/bin/sync-claude-profiles"
