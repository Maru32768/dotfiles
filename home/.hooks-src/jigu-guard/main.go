// jigu-guardはClaude Code、Codex、Antigravityのフック。
// PreToolUseではgit push / gh pr create|ready|mergeの前段でjigu guard pre-pushを呼んで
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
	"strconv"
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
	Action   string // "push", "pr-create", "pr-create-draft", "pr-ready", "pr-merge"
	Cwd      string
	Remote   string
	Ref      string
	PrTarget string
	PrRepo   string
	NoVerify bool
}

type guardOutput struct {
	OK     bool   `json:"ok"`
	Reason string `json:"reason"`
	Next   string `json:"next"`
}

var (
	quickPreFilter = regexp.MustCompile(`(?i)\b(?:git(?:\.exe)?\b.*\bpush\b|gh(?:\.exe)?\b.*\bpr\b.*\b(?:create|ready|merge)\b)`)
	heredocOp      = regexp.MustCompile(`<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?`)
	safeID         = regexp.MustCompile(`[^A-Za-z0-9._-]`)
	gitBashDrive   = regexp.MustCompile(`^/([A-Za-z])(/|$)`)

	agyMarkerDir   = os.TempDir()
	jiguRunner     = defaultJiguRunner
	prHeadResolver = defaultPrHeadResolver
)

func nativePath(path, goos string) string {
	if goos != "windows" {
		return path
	}
	return gitBashDrive.ReplaceAllString(path, "$1:/")
}

// クォート･エスケープ･heredoc本体を考慮し、コマンド連結子(;, \n, &&, ||, |)で分割する。
func splitCommandSegments(s string) []string {
	var segments []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	var heredocDelim string

	flush := func() {
		if trimmed := strings.TrimSpace(cur.String()); trimmed != "" {
			segments = append(segments, trimmed)
		}
		cur.Reset()
	}

	// heredoc本体を読み飛ばすため、改行単位で境界を見ながら走査する。
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if heredocDelim != "" {
			// heredoc終端行を待つ
			lineEnd := strings.IndexByte(s[i:], '\n')
			var line string
			if lineEnd < 0 {
				line = s[i:]
				i = len(s)
			} else {
				line = s[i : i+lineEnd]
				i += lineEnd
			}
			if strings.TrimSpace(strings.TrimRight(line, "\r")) == heredocDelim {
				heredocDelim = ""
			}
			continue
		}

		switch {
		case inSingle:
			if ch == '\'' {
				inSingle = false
			}
			cur.WriteByte(ch)
		case inDouble:
			if ch == '\\' && i+1 < len(s) {
				cur.WriteByte(ch)
				i++
				cur.WriteByte(s[i])
			} else {
				if ch == '"' {
					inDouble = false
				}
				cur.WriteByte(ch)
			}
		case ch == '\\' && i+1 < len(s) && s[i+1] == '\n':
			i++
		case ch == '\'':
			inSingle = true
			cur.WriteByte(ch)
		case ch == '"':
			inDouble = true
			cur.WriteByte(ch)
		case ch == '\n':
			seg := cur.String()
			if m := heredocOp.FindStringSubmatch(seg); m != nil {
				heredocDelim = m[1]
			}
			flush()
		case ch == ';':
			flush()
		case ch == '&' && i+1 < len(s) && s[i+1] == '&':
			flush()
			i++
		case ch == '|':
			flush()
			if i+1 < len(s) && s[i+1] == '|' {
				i++
			}
		case ch == '(' || ch == ')':
			// サブシェル括弧は境界として扱い、(cd /x && git push)の内部を解析できるようにする
			flush()
		default:
			cur.WriteByte(ch)
		}
	}
	flush()
	return segments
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

// 先頭の環境変数代入･timeout･env･command･PowerShellの&を剥がす。
func stripCommandWrappers(tokens []string) []string {
	i := 0
	for i < len(tokens) {
		t := tokens[i]
		if t == "&" || (strings.Contains(t, "=") && !strings.HasPrefix(t, "-")) {
			i++
			continue
		}
		name := baseCmdName(t)
		switch name {
		case "env", "command", "nohup":
			i++
			for i < len(tokens) && (strings.HasPrefix(tokens[i], "-") || strings.Contains(tokens[i], "=")) {
				i++
			}
		case "timeout":
			i++
			for i < len(tokens) && strings.HasPrefix(tokens[i], "-") {
				opt := tokens[i]
				i++
				if (opt == "-k" || opt == "-s" || opt == "--kill-after" || opt == "--signal") && i < len(tokens) {
					i++
				}
			}
			// timeoutのduration引数
			if i < len(tokens) {
				i++
			}
		default:
			return tokens[i:]
		}
	}
	return nil
}

// コマンド文字列から監視対象のgit push / gh pr create|ready|mergeを抽出する。
func extractGuardRequests(command, baseCwd string) []guardRequest {
	if !quickPreFilter.MatchString(command) {
		return nil
	}
	curCwd := nativePath(baseCwd, runtime.GOOS)
	var reqs []guardRequest

	for _, rawPart := range splitCommandSegments(command) {
		tokens := stripCommandWrappers(splitTokens(rawPart))
		if len(tokens) == 0 {
			continue
		}
		cmd := baseCmdName(tokens[0])

		switch cmd {
		case "cd", "set-location", "sl", "pushd", "push-location":
			for _, arg := range tokens[1:] {
				if strings.HasPrefix(arg, "-") {
					continue
				}
				// 未展開の変数($REPO等)を含むcdは移動先が不明なのでcwdを壊さない
				if strings.Contains(arg, "$") {
					break
				}
				curCwd = resolveDir(curCwd, arg)
				break
			}
		case "git":
			reqs = append(reqs, parseGitPush(tokens[1:], curCwd)...)
		case "gh":
			if req, ok := parseGhPr(tokens[1:], curCwd); ok {
				reqs = append(reqs, req)
			}
		}
	}
	return reqs
}

func parseGitPush(args []string, curCwd string) []guardRequest {
	cwd := curCwd
	i := 0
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
		return nil
	}

	pushArgs := args[i+1:]
	noVerify := false
	var positionals []string
	for j := 0; j < len(pushArgs); j++ {
		a := pushArgs[j]
		switch a {
		case "-h", "--help", "-n", "--dry-run", "-d", "--delete":
			return nil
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

	remote := ""
	if len(positionals) >= 1 {
		remote = positionals[0]
	}
	if len(positionals) <= 1 {
		return []guardRequest{{
			Action:   "push",
			Cwd:      cwd,
			Remote:   remote,
			NoVerify: noVerify,
		}}
	}

	// positionals[1:]の全refspecを検査する(2つ目以降にデフォルトブランチがある場合も逃さない)
	var out []guardRequest
	for _, rawSpec := range positionals[1:] {
		spec := strings.TrimPrefix(rawSpec, "+")
		if strings.HasPrefix(spec, ":") {
			// リモートブランチ削除(git push origin :branch)は対象外
			continue
		}
		ref := spec
		if idx := strings.IndexByte(spec, ':'); idx >= 0 {
			ref = spec[idx+1:]
		}
		out = append(out, guardRequest{
			Action:   "push",
			Cwd:      cwd,
			Remote:   remote,
			Ref:      ref,
			NoVerify: noVerify,
		})
	}
	return out
}

func parseGhPr(args []string, curCwd string) (guardRequest, bool) {
	repo := ""
	i := 0
	for i < len(args) {
		a := args[i]
		if (a == "-R" || a == "--repo") && i+1 < len(args) {
			repo = args[i+1]
			i += 2
			continue
		}
		if strings.HasPrefix(a, "--repo=") {
			repo = strings.TrimPrefix(a, "--repo=")
			i++
			continue
		}
		if strings.HasPrefix(a, "-") {
			i++
			continue
		}
		break
	}
	if i+1 >= len(args) || args[i] != "pr" {
		return guardRequest{}, false
	}
	sub := args[i+1]
	if sub != "ready" && sub != "merge" && sub != "create" {
		return guardRequest{}, false
	}

	draft := false
	prTarget := ""
	rest := args[i+2:]
	for j := 0; j < len(rest); j++ {
		a := rest[j]
		switch a {
		case "-h", "--help":
			return guardRequest{}, false
		case "-d", "--draft":
			draft = true
		case "-R", "--repo":
			if j+1 < len(rest) {
				repo = rest[j+1]
				j++
			}
		case "-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-H", "--head",
			"-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p", "--project", "-r", "--reviewer",
			"--subject", "--match-head-commit":
			j++
		default:
			if strings.HasPrefix(a, "--repo=") {
				repo = strings.TrimPrefix(a, "--repo=")
				continue
			}
			if strings.HasPrefix(a, "-") {
				continue
			}
			if prTarget == "" {
				prTarget = a
			}
		}
	}

	action := "pr-" + sub
	if sub == "create" && draft {
		action = "pr-create-draft"
	}
	return guardRequest{
		Action:   action,
		Cwd:      curCwd,
		PrTarget: prTarget,
		PrRepo:   repo,
	}, true
}

func nodeMajorVersion(nodeBin string) int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, nodeBin, "-p", "parseInt(process.versions.node,10)").Output()
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return 0
	}
	return n
}

func resolveJiguCmd(args []string) (string, []string, error) {
	if custom := strings.TrimSpace(os.Getenv("JIGU_BIN")); custom != "" {
		if runtime.GOOS == "windows" && strings.HasSuffix(strings.ToLower(custom), ".cmd") {
			return "cmd.exe", append([]string{"/c", custom}, args...), nil
		}
		return custom, args, nil
	}
	if home, err := os.UserHomeDir(); err == nil {
		// Windowsではcmd.exe /cを介すとGit ref内のシェル特殊文字が再展開されるため、
		// nodeまたはmiseへjigu.mjsとargvを直接渡す。
		if runtime.GOOS == "windows" {
			mjsPath := filepath.Join(home, ".local", "bin", "jigu.mjs")
			if _, err := os.Stat(mjsPath); err == nil {
				if nodeBin, err := exec.LookPath("node"); err == nil && nodeMajorVersion(nodeBin) >= 26 {
					return nodeBin, append([]string{mjsPath}, args...), nil
				}
				if miseBin, err := exec.LookPath("mise"); err == nil {
					return miseBin, append([]string{"exec", "node@26", "--", "node", mjsPath}, args...), nil
				}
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
	return found, args, nil
}

func defaultPrHeadResolver(cwd, target, repo string) (string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	args := []string{"pr", "view"}
	if target != "" {
		args = append(args, target)
	}
	if repo != "" {
		args = append(args, "-R", repo)
	}
	args = append(args, "--json", "headRefOid", "--jq", ".headRefOid")
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.WaitDelay = 1 * time.Second
	if cwd != "" {
		cmd.Dir = cwd
	}
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	sha := strings.TrimSpace(string(out))
	if len(sha) < 7 {
		return "", false
	}
	return sha, true
}

func defaultJiguRunner(cwd string, args []string) (int, string, string, error) {
	bin, fullArgs, err := resolveJiguCmd(args)
	if err != nil {
		return 0, "", "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, bin, fullArgs...)
	cmd.WaitDelay = 2 * time.Second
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
		if req.Action == "push" {
			// PreToolUseではskipの一回券を消費せず、実Git pre-pushフックに消費させる。
			args = append(args, "--peek-skip")
		}
		if req.Remote != "" {
			args = append(args, "--remote", req.Remote)
		}
		if req.Ref != "" {
			args = append(args, "--ref", req.Ref)
		}
		if req.NoVerify {
			args = append(args, "--no-verify")
		}
		if req.Action == "pr-ready" || req.Action == "pr-merge" {
			// 別PR番号や別リポジトリ(-R)の操作ではPRの実head SHAを照合する。
			if req.PrTarget != "" || req.PrRepo != "" {
				sha, ok := prHeadResolver(req.Cwd, req.PrTarget, req.PrRepo)
				if !ok {
					// 別リポジトリ指定でhead解決できないときは手元の無関係なHEADで誤ブロックしない
					if req.PrRepo != "" {
						continue
					}
				} else {
					args = append(args, "--sha", sha)
				}
			}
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

func fetchBriefStatus(cwd string) (string, bool) {
	dir := nativePath(cwd, runtime.GOOS)
	rc, out, _, err := jiguRunner(dir, []string{"status", "--brief"})
	if err != nil || rc != 0 {
		return "", false
	}
	return strings.TrimSpace(out), true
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
		brief, ok := fetchBriefStatus(cwd)
		if ok {
			// 非Gitディレクトリ(brief空)でも成功時はマーカーを残し、毎ターンのNode起動を避ける
			_ = os.WriteFile(marker, []byte(cwd+"\n"), 0o600)
		}
		if brief == "" {
			_, err := io.WriteString(stdout, "{}\n")
			return err
		}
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
		if brief, ok := fetchBriefStatus(call.Cwd); ok && brief != "" {
			return json.NewEncoder(stdout).Encode(map[string]any{
				"hookSpecificOutput": map[string]string{
					"hookEventName":     "SessionStart",
					"additionalContext": brief,
				},
			})
		}
		return nil
	}

	// 4. Claude Code / Codex PreToolUse (Bash / PowerShell)
	if call.ToolName == "Bash" || call.ToolName == "PowerShell" {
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
