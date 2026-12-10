// jigu-guardはClaude Code、Codex、Antigravityのフック。
// PreToolUseではgit push / gh pr ready / gh pr mergeの前段でjigu guard pre-pushを呼んで
// 未検証の着地を止め、SessionStart / PreInvocationではjigu status --briefを文脈に注入する。
// 対象外のコマンドは正規表現の前段フィルタで即座に通過させ、Node起動の負荷を避ける。
package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

type hookInput struct {
	// Claude Code / Codex形式
	HookEventName string `json:"hook_event_name"`
	SessionID     string `json:"session_id"`
	Cwd           string `json:"cwd"`
	ToolName      string `json:"tool_name"`
	ToolInput     struct {
		Command string `json:"command"`
	} `json:"tool_input"`

	// Antigravity形式(camelCase)
	AgyHookEventName string `json:"hookEventName"`
	InvocationNum    *int   `json:"invocationNum"`
	ConversationID   string `json:"conversationId"`
	ToolCall         *struct {
		Name string `json:"name"`
		Args struct {
			CommandLine string `json:"CommandLine"`
			Command     string `json:"command"`
			Cwd         string `json:"Cwd"`
		} `json:"args"`
	} `json:"toolCall"`
}

type guardRequest struct {
	Action   string // "push", "pr-ready", "pr-merge"
	Cwd      string
	Ref      string
	NoVerify bool
}

type guardOutput struct {
	OK     bool   `json:"ok"`
	Reason string `json:"reason"`
	Next   string `json:"next"`
}

var (
	commandSeparator = regexp.MustCompile(`[;\n|]|&&|\|\|`)
	quickPreFilter   = regexp.MustCompile(`(?i)\b(?:git(?:\.exe)?\b.*\bpush\b|gh(?:\.exe)?\b.*\bpr\b.*\b(?:ready|merge)\b)`)
	safeID           = regexp.MustCompile(`[^A-Za-z0-9._-]`)
	gitBashDrive     = regexp.MustCompile(`^/([A-Za-z])(/|$)`)

	agyMarkerDir = os.TempDir()
	jiguRunner   = defaultJiguRunner
)

func nativePath(path, goos string) string {
	if goos != "windows" {
		return path
	}
	return gitBashDrive.ReplaceAllString(path, "$1:/")
}

// 簡易シェル字句分割。クォート内のスペースを保ち、パスと引数を取る。
func splitTokens(s string) []string {
	var tokens []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	hasToken := false

	flush := func() {
		if hasToken {
			tokens = append(tokens, cur.String())
			cur.Reset()
			hasToken = false
		}
	}

	for i := 0; i < len(s); i++ {
		ch := s[i]
		switch {
		case inSingle:
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(ch)
			}
			hasToken = true
		case inDouble:
			if ch == '"' {
				inDouble = false
			} else if ch == '\\' && i+1 < len(s) && (s[i+1] == '"' || s[i+1] == '\\') {
				i++
				cur.WriteByte(s[i])
			} else {
				cur.WriteByte(ch)
			}
			hasToken = true
		case ch == '\'':
			inSingle = true
			hasToken = true
		case ch == '"':
			inDouble = true
			hasToken = true
		case ch == ' ' || ch == '\t' || ch == '\r':
			flush()
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	flush()
	return tokens
}

func resolveDir(base, dir string) string {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return base
	}
	if strings.HasPrefix(dir, "~/") || strings.HasPrefix(dir, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			dir = filepath.Join(home, dir[2:])
		}
	}
	dir = nativePath(dir, runtime.GOOS)
	if base != "" && !filepath.IsAbs(dir) {
		return filepath.Join(base, dir)
	}
	return dir
}

func baseCmdName(tok string) string {
	name := strings.ToLower(filepath.Base(tok))
	return strings.TrimSuffix(name, ".exe")
}

// コマンド文字列から監視対象のgit push / gh pr ready / gh pr mergeを抽出する。
func extractGuardRequests(command, baseCwd string) []guardRequest {
	if !quickPreFilter.MatchString(command) {
		return nil
	}
	curCwd := nativePath(baseCwd, runtime.GOOS)
	var reqs []guardRequest

	for _, rawPart := range commandSeparator.Split(command, -1) {
		tokens := splitTokens(strings.TrimSpace(rawPart))
		if len(tokens) == 0 {
			continue
		}
		// PowerShellの&やenv代入などを先頭から飛ばす
		start := 0
		for start < len(tokens) {
			t := tokens[start]
			if t == "&" || (strings.Contains(t, "=") && !strings.HasPrefix(t, "-")) {
				start++
				continue
			}
			break
		}
		if start >= len(tokens) {
			continue
		}
		tokens = tokens[start:]
		cmd := baseCmdName(tokens[0])

		switch cmd {
		case "cd", "set-location", "sl", "pushd", "push-location":
			for _, arg := range tokens[1:] {
				if strings.HasPrefix(arg, "-") {
					continue
				}
				curCwd = resolveDir(curCwd, arg)
				break
			}
		case "git":
			if req, ok := parseGitPush(tokens[1:], curCwd); ok {
				reqs = append(reqs, req)
			}
		case "gh":
			if req, ok := parseGhPr(tokens[1:], curCwd); ok {
				reqs = append(reqs, req)
			}
		}
	}
	return reqs
}

func parseGitPush(args []string, curCwd string) (guardRequest, bool) {
	cwd := curCwd
	i := 0
	// gitのグローバルオプション(-C, -c, --git-dir等)を読み飛ばしてサブコマンドを探す
	for i < len(args) {
		a := args[i]
		if a == "-C" && i+1 < len(args) {
			cwd = resolveDir(cwd, args[i+1])
			i += 2
			continue
		}
		if strings.HasPrefix(a, "-C") && len(a) > 2 {
			cwd = resolveDir(cwd, a[2:])
			i++
			continue
		}
		if (a == "-c" || a == "--git-dir" || a == "--work-tree" || a == "--namespace") && i+1 < len(args) {
			i += 2
			continue
		}
		if strings.HasPrefix(a, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(args) || args[i] != "push" {
		return guardRequest{}, false
	}

	pushArgs := args[i+1:]
	noVerify := false
	var positionals []string
	for j := 0; j < len(pushArgs); j++ {
		a := pushArgs[j]
		switch a {
		case "-h", "--help", "-n", "--dry-run", "-d", "--delete":
			return guardRequest{}, false
		case "--no-verify":
			noVerify = true
		case "--repo", "-o", "--push-option", "--receive-pack", "--exec":
			j++
		default:
			if strings.HasPrefix(a, "-") {
				continue
			}
			positionals = append(positionals, a)
		}
	}

	// positionals: [remote, refspec...]
	ref := ""
	if len(positionals) >= 2 {
		spec := strings.TrimPrefix(positionals[1], "+")
		if strings.HasPrefix(spec, ":") {
			// リモートブランチ削除(git push origin :branch)は対象外
			return guardRequest{}, false
		}
		if idx := strings.IndexByte(spec, ':'); idx >= 0 {
			ref = spec[idx+1:]
		} else {
			ref = spec
		}
	}

	return guardRequest{
		Action:   "push",
		Cwd:      cwd,
		Ref:      ref,
		NoVerify: noVerify,
	}, true
}

func parseGhPr(args []string, curCwd string) (guardRequest, bool) {
	if len(args) < 2 || args[0] != "pr" {
		return guardRequest{}, false
	}
	sub := args[1]
	if sub != "ready" && sub != "merge" {
		return guardRequest{}, false
	}
	for _, a := range args[2:] {
		if a == "-h" || a == "--help" {
			return guardRequest{}, false
		}
	}
	return guardRequest{
		Action: "pr-" + sub,
		Cwd:    curCwd,
	}, true
}

func resolveJiguCmd(args []string) (string, []string, error) {
	if custom := strings.TrimSpace(os.Getenv("JIGU_BIN")); custom != "" {
		if runtime.GOOS == "windows" && strings.HasSuffix(strings.ToLower(custom), ".cmd") {
			return "cmd.exe", append([]string{"/c", custom}, args...), nil
		}
		return custom, args, nil
	}
	if home, err := os.UserHomeDir(); err == nil {
		if runtime.GOOS == "windows" {
			cmdPath := filepath.Join(home, ".local", "bin", "jigu.cmd")
			if _, err := os.Stat(cmdPath); err == nil {
				return "cmd.exe", append([]string{"/c", cmdPath}, args...), nil
			}
		} else {
			binPath := filepath.Join(home, ".local", "bin", "jigu")
			if _, err := os.Stat(binPath); err == nil {
				return binPath, args, nil
			}
		}
	}
	found, err := exec.LookPath("jigu")
	if err != nil {
		return "", nil, err
	}
	if runtime.GOOS == "windows" && strings.HasSuffix(strings.ToLower(found), ".cmd") {
		return "cmd.exe", append([]string{"/c", found}, args...), nil
	}
	return found, args, nil
}

func defaultJiguRunner(cwd string, args []string) (int, string, string, error) {
	bin, fullArgs, err := resolveJiguCmd(args)
	if err != nil {
		return 0, "", "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, bin, fullArgs...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err = cmd.Run()
	rc := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			rc = exitErr.ExitCode()
			err = nil
		}
	}
	return rc, strings.TrimSpace(stdout.String()), strings.TrimSpace(stderr.String()), err
}

func checkRequests(reqs []guardRequest) string {
	for _, req := range reqs {
		args := []string{"guard", "pre-push", "--action", req.Action, "--fail-open", "--json"}
		if req.Ref != "" {
			args = append(args, "--ref", req.Ref)
		}
		if req.NoVerify {
			args = append(args, "--no-verify")
		}
		rc, out, stderr, err := jiguRunner(req.Cwd, args)
		if err != nil || rc != 1 {
			continue
		}
		var parsed guardOutput
		if json.Unmarshal([]byte(out), &parsed) == nil && parsed.Reason != "" {
			next := cmp.Or(parsed.Next, "jigu gate")
			return fmt.Sprintf("Blocked by jigu (%s).\nNext: %s", parsed.Reason, next)
		}
		if stderr != "" {
			return stderr
		}
		return "Blocked by jigu: unverified landing.\nNext: jigu gate"
	}
	return ""
}

func fetchBriefStatus(cwd string) string {
	dir := nativePath(cwd, runtime.GOOS)
	rc, out, _, err := jiguRunner(dir, []string{"status", "--brief"})
	if err != nil || rc != 0 {
		return ""
	}
	return strings.TrimSpace(out)
}

func agyMarkerPath(conversationID string) string {
	id := safeID.ReplaceAllString(conversationID, "_")
	if id == "" {
		id = "default"
	}
	return filepath.Join(agyMarkerDir, "jigu-agy-seen-"+id+".txt")
}

func (call hookInput) isAntigravityPreInvocation() bool {
	return call.InvocationNum != nil || call.AgyHookEventName == "PreInvocation"
}

func run(stdin io.Reader, stdout io.Writer) error {
	var call hookInput
	if err := json.NewDecoder(stdin).Decode(&call); err != nil {
		return fmt.Errorf("read hook input: %w", err)
	}

	// 1. Antigravity PreInvocation: 会話とcwdの組み合わせにつき1回だけjigu status --briefを差し込む
	if call.isAntigravityPreInvocation() {
		cwd := nativePath(call.Cwd, runtime.GOOS)
		marker := agyMarkerPath(call.ConversationID)
		if prev, err := os.ReadFile(marker); err == nil && strings.TrimSpace(string(prev)) == cwd {
			_, err := io.WriteString(stdout, "{}\n")
			return err
		}
		brief := fetchBriefStatus(cwd)
		if brief == "" {
			_, err := io.WriteString(stdout, "{}\n")
			return err
		}
		_ = os.WriteFile(marker, []byte(cwd+"\n"), 0o600)
		return json.NewEncoder(stdout).Encode(map[string]any{
			"injectSteps": []map[string]any{
				{
					"systemMessage": map[string]string{
						"systemMessage": brief,
					},
				},
			},
		})
	}

	// 2. Antigravity PreToolUse
	if call.ToolCall != nil && call.ToolCall.Name != "" {
		if call.ToolCall.Name == "run_command" {
			cmd := cmp.Or(call.ToolCall.Args.CommandLine, call.ToolCall.Args.Command)
			cwd := cmp.Or(call.ToolCall.Args.Cwd, call.Cwd)
			if reason := checkRequests(extractGuardRequests(cmd, cwd)); reason != "" {
				return json.NewEncoder(stdout).Encode(map[string]string{
					"decision": "deny",
					"reason":   reason,
				})
			}
		}
		_, err := io.WriteString(stdout, "{\"decision\":\"allow\"}\n")
		return err
	}

	// 3. Claude Code / Codex SessionStart
	if call.HookEventName == "SessionStart" || call.ToolName == "" {
		if brief := fetchBriefStatus(call.Cwd); brief != "" {
			return json.NewEncoder(stdout).Encode(map[string]any{
				"hookSpecificOutput": map[string]string{
					"hookEventName":     "SessionStart",
					"additionalContext": brief,
				},
			})
		}
		return nil
	}

	// 4. Claude Code / Codex PreToolUse (Bash)
	if call.ToolName == "Bash" {
		if reason := checkRequests(extractGuardRequests(call.ToolInput.Command, call.Cwd)); reason != "" {
			return json.NewEncoder(stdout).Encode(map[string]any{
				"hookSpecificOutput": map[string]string{
					"hookEventName":            "PreToolUse",
					"permissionDecision":       "deny",
					"permissionDecisionReason": reason,
				},
			})
		}
	}
	return nil
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		// 関所フック自体の読み込み障害で通常作業を止めない
		fmt.Fprintln(os.Stderr, "jigu-guard:", err)
	}
}
