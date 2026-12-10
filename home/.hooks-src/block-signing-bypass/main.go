// block-signing-bypassはClaude Code、Codex、AntigravityのPreToolUseフック。
// エージェントがgitコミットの署名やgitフックを回避するのを止める。
//
// ツール呼び出しのJSONを標準入力で受け取り、署名やフックを無効化･差し替えする操作や、
// git commitを通らないコミット作成を拒否する。
// 入力 JSON の形から Claude Code / Codex (snake_case) と Antigravity (toolCall) を判別し、
// それぞれの形式に合わせて結果を標準出力へ返す。
// コマンド文字列の照合なので全ての回避方法は防げない。禁止フラグに言及しただけの
// コマンドも拒否する。
package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
)

const (
	signingKey    = `(?:commit\.gpgsign|tag\.gpgsign|tag\.forcesignannotated|rebase\.gpgsign|gpg\.[a-z0-9.]+|user\.signingkey|core\.hookspath|include\.path|includeif\..+?\.path)`
	gitConfigFile = `(?:\.gitconfig(?:\.local)?|\.git[/\\]config|\.config[/\\]git[/\\]config)`
)

var commandRules = []struct {
	pattern *regexp.Regexp
	label   string
}{
	{regexp.MustCompile(`(?i)--no-gpg-sign\b`), "--no-gpg-sign"},
	{regexp.MustCompile(`(?im)--no-sign(?:\s|$)`), "--no-sign"},
	{regexp.MustCompile(`(?i)--no-verify\b`), "--no-verify"},
	{regexp.MustCompile(`(?im)(?:^|[\s'"])(?:-c|--config-env)[=\s]+['"]?` + signingKey),
		"a signing or hook setting overridden with -c or --config-env"},
	{regexp.MustCompile(`(?i)\bGIT_CONFIG\w*=`), "a GIT_CONFIG_* environment override"},
	{regexp.MustCompile(`(?i)\b(?:HOME|XDG_CONFIG_HOME)=\S*[^;&|\n]*\bgit\b`),
		"git run with a different config home"},
	{regexp.MustCompile(`(?i)\bgit\b[^;&|\n]*\b(?:commit-tree|fast-import)\b`),
		"a commit created without git commit"},
	{regexp.MustCompile(`(?i)(?:>|\btee\b|\bsed\s+-\S*i|\bperl\s+-\S*i|\bmv\b|\bcp\b|\brm\b)[^;&|\n]*` + gitConfigFile),
		"a direct write to a git config file"},
}

// git config の読み取りは許可し、値の設定や削除だけを止める。
var (
	commandSeparator = regexp.MustCompile(`[;\n|]|&&`)
	configCall       = regexp.MustCompile(`(?i)\bgit\b.*\bconfig\b`)
	hasSigningKey    = regexp.MustCompile(`(?i)` + signingKey)
	configRead       = regexp.MustCompile(`(?i)\s(?:--get\S*|--list|-l|get|list)(?:\s|$)`)
	configValue      = regexp.MustCompile(`(?i)` + signingKey + `['"]?\s+\S`)
	configRemove     = regexp.MustCompile(`(?i)\s(?:--unset\S*|unset|--remove-section|remove-section|--rename-section|rename-section|--replace-all|--add|set)\s`)
	configFilePath   = regexp.MustCompile(`(?i)` + gitConfigFile + `$`)
	patchFileHeader  = regexp.MustCompile(`^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$`)
)

func commandProblem(command string) string {
	for _, rule := range commandRules {
		if rule.pattern.MatchString(command) {
			return rule.label
		}
	}
	for _, words := range splitShellCommands(command) {
		if hasCommitShortNoVerify(words) {
			return "git commit -n (--no-verify)"
		}
	}
	for _, part := range commandSeparator.Split(command, -1) {
		if !configCall.MatchString(part) || !hasSigningKey.MatchString(part) || configRead.MatchString(part) {
			continue
		}
		if configValue.MatchString(part) || configRemove.MatchString(part) {
			return "a signing or hook setting changed with git config"
		}
	}
	return ""
}

// クォートを考慮してコマンド区切り(; | & 改行 括弧)ごとに単語列へ分割する。
func splitShellCommands(s string) [][]string {
	var cmds [][]string
	var words []string
	var cur strings.Builder
	inToken := false
	quote := byte(0)

	flushWord := func() {
		if inToken {
			words = append(words, cur.String())
			cur.Reset()
			inToken = false
		}
	}
	flushCmd := func() {
		flushWord()
		if len(words) > 0 {
			cmds = append(cmds, words)
			words = nil
		}
	}

	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if quote == '"' && c == '\\' && i+1 < len(s) && (s[i+1] == '"' || s[i+1] == '\\') {
				i++
				cur.WriteByte(s[i])
			} else if c == quote {
				quote = 0
			} else {
				cur.WriteByte(c)
			}
			continue
		}
		switch c {
		case ' ', '\t', '\r':
			flushWord()
		case ';', '|', '&', '\n', '(', ')':
			flushCmd()
		case '\'', '"':
			quote = c
			inToken = true
		case '\\':
			inToken = true
			if i+1 < len(s) && (s[i+1] == ' ' || s[i+1] == '\'' || s[i+1] == '"' || s[i+1] == ';' || s[i+1] == '|' || s[i+1] == '&') {
				i++
				cur.WriteByte(s[i])
			} else {
				cur.WriteByte(c)
			}
		default:
			inToken = true
			cur.WriteByte(c)
		}
	}
	flushCmd()
	return cmds
}

func isGitBinary(tok string) bool {
	base := tok
	if idx := strings.LastIndexAny(base, `/\`); idx >= 0 {
		base = base[idx+1:]
	}
	lower := strings.ToLower(base)
	return lower == "git" || lower == "git.exe"
}

func hasCommitShortNoVerify(words []string) bool {
	i := 0
	for i < len(words) {
		if isGitBinary(words[i]) {
			i++
			break
		}
		i++
	}
	if i >= len(words) {
		return false
	}
	// gitのグローバルオプションを飛ばしてサブコマンド位置まで進める。
	for i < len(words) {
		w := words[i]
		if !strings.HasPrefix(w, "-") {
			break
		}
		switch w {
		case "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source":
			i += 2
		default:
			i++
		}
	}
	if i >= len(words) || !strings.EqualFold(words[i], "commit") {
		return false
	}
	for i++; i < len(words); i++ {
		w := words[i]
		if w == "--" {
			break
		}
		if strings.HasPrefix(w, "--") {
			if !strings.Contains(w, "=") {
				switch w {
				case "--message", "--file", "--reuse-message", "--reedit-message",
					"--fixup", "--squash", "--author", "--date", "--cleanup",
					"--trailer", "--pathspec-from-file", "--template":
					i++
				}
			}
			continue
		}
		if !strings.HasPrefix(w, "-") || len(w) < 2 {
			continue
		}
		for j := 1; j < len(w); j++ {
			switch w[j] {
			case 'n':
				return true
			case 'm', 'F', 'C', 'c', 't':
				if j == len(w)-1 {
					i++
				}
				j = len(w)
			case 'u', 'S':
				j = len(w)
			}
		}
	}
	return false
}

func fileProblem(path string) string {
	if configFilePath.MatchString(strings.TrimSpace(path)) {
		return "a direct edit of a git config file"
	}
	return ""
}

func patchProblem(patch string) string {
	for _, line := range strings.Split(patch, "\n") {
		line = strings.TrimRight(line, "\r")
		if m := patchFileHeader.FindStringSubmatch(line); m != nil {
			if problem := fileProblem(m[1]); problem != "" {
				return problem
			}
		}
	}
	return ""
}

type hookInput struct {
	// Claude Code / Codex 形式
	ToolName  string `json:"tool_name"`
	ToolInput struct {
		Command  string          `json:"command"`
		FilePath string          `json:"file_path"`
		Input    string          `json:"input"`
		Patch    string          `json:"patch"`
		Cmd      json.RawMessage `json:"cmd"`
	} `json:"tool_input"`

	// Antigravity 形式 (camelCase)
	ToolCall *struct {
		Name string `json:"name"`
		Args struct {
			CommandLine string `json:"CommandLine"`
			Command     string `json:"command"`
			Path        string `json:"Path"`
			TargetFile  string `json:"TargetFile"`
			FilePath    string `json:"file_path"`
		} `json:"args"`
	} `json:"toolCall"`
}

func extractPatchTexts(input hookInput) []string {
	var texts []string
	for _, text := range []string{input.ToolInput.Command, input.ToolInput.Input, input.ToolInput.Patch} {
		if text != "" {
			texts = append(texts, text)
		}
	}
	if len(input.ToolInput.Cmd) > 0 {
		var s string
		if err := json.Unmarshal(input.ToolInput.Cmd, &s); err == nil && s != "" {
			texts = append(texts, s)
		} else {
			var arr []string
			if err := json.Unmarshal(input.ToolInput.Cmd, &arr); err == nil {
				texts = append(texts, arr...)
			}
		}
	}
	return texts
}

func denyReason(problem string) string {
	return "Blocked: " + problem + ". Commit signing and git hooks must not be bypassed. " +
		"Report the error to the user and let them handle or decide."
}

func run(stdin io.Reader, stdout io.Writer) error {
	var call hookInput
	if err := json.NewDecoder(stdin).Decode(&call); err != nil {
		return fmt.Errorf("read tool call: %w", err)
	}

	if call.ToolCall != nil && call.ToolCall.Name != "" {
		var problem string
		if call.ToolCall.Name == "run_command" {
			problem = commandProblem(cmp.Or(call.ToolCall.Args.CommandLine, call.ToolCall.Args.Command))
		} else {
			problem = fileProblem(cmp.Or(call.ToolCall.Args.Path, call.ToolCall.Args.TargetFile, call.ToolCall.Args.FilePath))
		}
		if problem == "" {
			// Antigravityではauto_approveが確認を省略し、allowは既定の権限判定に委ねる。
			_, err := io.WriteString(stdout, "{\"decision\":\"allow\"}\n")
			return err
		}
		return json.NewEncoder(stdout).Encode(map[string]string{
			"decision": "deny",
			"reason":   denyReason(problem),
		})
	}

	var problem string
	switch call.ToolName {
	case "Bash":
		problem = commandProblem(call.ToolInput.Command)
	case "apply_patch":
		for _, text := range extractPatchTexts(call) {
			if problem = patchProblem(text); problem != "" {
				break
			}
		}
	default:
		problem = fileProblem(call.ToolInput.FilePath)
	}
	if problem == "" {
		return nil
	}

	return json.NewEncoder(stdout).Encode(map[string]any{
		"hookSpecificOutput": map[string]string{
			"hookEventName":            "PreToolUse",
			"permissionDecision":       "deny",
			"permissionDecisionReason": denyReason(problem),
		},
	})
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "block-signing-bypass:", err)
		os.Exit(1)
	}
}
