# pstackスキルの読み替えとClaude Code固有のガード

`pstack@pstack-claude`プラグインは無効にし、選んだスキルと共有参照ファイル(`~/.claude/skills/poteto-mode/`)だけを`skills.toml`で展開している。Claude Codeでは次で読み替える。

- スキルが`subagent_type: "pstack:<名前>"`を指定したときは、`general-purpose`でサブエージェントを起こし、プロンプトの先頭で`~/.claude/skills/poteto-mode/references/agents/<名前>.md`を全文読ませる
- `<plugin>/skills/...`のようなプラグイン相対パスは`~/.claude/skills/...`と読む
- `no-comments`を実行するときは、共通指示のガードに加えて、`ponytail`が義務づける`shortcut:`コメントも残す前提をサブエージェントへ渡す
