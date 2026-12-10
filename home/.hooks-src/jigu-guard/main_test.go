package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestNativePath(t *testing.T) {
	if got := nativePath("/c/Users/maru/repo", "windows"); got != "c:/Users/maru/repo" {
		t.Fatalf("got %q", got)
	}
	if got := nativePath("/c/Users/maru/repo", "linux"); got != "/c/Users/maru/repo" {
		t.Fatalf("got %q", got)
	}
}

func TestExtractGuardRequests(t *testing.T) {
	baseDir := t.TempDir()
	repoDir := filepath.Join(baseDir, "repo")
	otherDir := filepath.Join(baseDir, "other")
	subDir := filepath.Join(baseDir, "sub")

	tests := []struct {
		name    string
		cmd     string
		baseCwd string
		want    []guardRequest
	}{
		{
			name:    "unrelated command is skipped immediately",
			cmd:     "git status && npm test",
			baseCwd: repoDir,
			want:    nil,
		},
		{
			name:    "quoted semicolon and heredoc do not false-positive",
			cmd:     "git commit -m \"note; git push --no-verify\" && cat <<'EOF'\ngh pr merge 12\nEOF",
			baseCwd: repoDir,
			want:    nil,
		},
		{
			name:    "plain git push",
			cmd:     "git push",
			baseCwd: repoDir,
			want:    []guardRequest{{Action: "push", Cwd: repoDir}},
		},
		{
			name:    "timeout wrapper and subshell cd",
			cmd:     `(cd "` + subDir + `" && timeout 120 git push --no-verify origin HEAD:master)`,
			baseCwd: repoDir,
			want:    []guardRequest{{Action: "push", Cwd: subDir, Remote: "origin", Ref: "master", NoVerify: true}},
		},
		{
			name:    "git -C push with multiple refspecs captures all targets",
			cmd:     `git -C "` + otherDir + `" push upstream feat/x main`,
			baseCwd: repoDir,
			want: []guardRequest{
				{Action: "push", Cwd: otherDir, Remote: "upstream", Ref: "feat/x"},
				{Action: "push", Cwd: otherDir, Remote: "upstream", Ref: "main"},
			},
		},
		{
			name:    "dry-run and branch delete are ignored",
			cmd:     "git push --dry-run origin main; git push origin :old-branch; git push --delete origin old",
			baseCwd: repoDir,
			want:    nil,
		},
		{
			name:    "gh -R pr ready, merge, create, and draft",
			cmd:     "gh -R owner/repo pr ready 42 && gh pr merge 42 --squash && gh pr create --title x && gh pr create --draft --title y",
			baseCwd: repoDir,
			want: []guardRequest{
				{Action: "pr-ready", Cwd: repoDir, PrTarget: "42", PrRepo: "owner/repo"},
				{Action: "pr-merge", Cwd: repoDir, PrTarget: "42"},
				{Action: "pr-create", Cwd: repoDir},
				{Action: "pr-create-draft", Cwd: repoDir},
			},
		},
		{
			name:    "gh pr merge --help is ignored",
			cmd:     "gh pr merge --help",
			baseCwd: repoDir,
			want:    nil,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := extractGuardRequests(tc.cmd, tc.baseCwd)
			if len(got) != len(tc.want) {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Errorf("req[%d] = %+v, want %+v", i, got[i], tc.want[i])
				}
			}
		})
	}
}

func TestPreToolUseClaudePowerShellAndAntigravity(t *testing.T) {
	origRunner := jiguRunner
	origPr := prHeadResolver
	defer func() {
		jiguRunner = origRunner
		prHeadResolver = origPr
	}()

	var lastArgs []string
	called := 0
	jiguRunner = func(cwd string, args []string) (int, string, string, error) {
		called++
		lastArgs = slices.Clone(args)
		return 1, `{"ok":false,"reason":"no_verified_run_for_tree:deadbeef","next":"jigu gate"}`, "", nil
	}
	prHeadResolver = func(cwd, target, repo string) (string, bool) {
		if target == "12" {
			return "abcdef1234567890", true
		}
		return "", false
	}

	// Non-matching command never invokes jigu
	var out bytes.Buffer
	if err := run(strings.NewReader(`{"tool_name":"Bash","cwd":"/repo","tool_input":{"command":"git status"}}`), &out); err != nil {
		t.Fatal(err)
	}
	if called != 0 || out.Len() != 0 {
		t.Fatalf("expected no call and empty output, got called=%d out=%q", called, out.String())
	}

	// Claude Code PowerShell PreToolUse deny passes --peek-skip
	out.Reset()
	if err := run(strings.NewReader(`{"tool_name":"PowerShell","cwd":"/repo","tool_input":{"command":"git push origin main"}}`), &out); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(lastArgs, "--peek-skip") {
		t.Fatalf("expected --peek-skip in push args, got %v", lastArgs)
	}
	var claudeResp struct {
		HookSpecificOutput struct {
			HookEventName            string `json:"hookEventName"`
			PermissionDecision       string `json:"permissionDecision"`
			PermissionDecisionReason string `json:"permissionDecisionReason"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal(out.Bytes(), &claudeResp); err != nil {
		t.Fatalf("invalid json %q: %v", out.String(), err)
	}
	if claudeResp.HookSpecificOutput.PermissionDecision != "deny" {
		t.Fatalf("expected deny, got %+v", claudeResp)
	}

	// Antigravity PreToolUse resolves PR #12 headRefOid and passes --sha
	out.Reset()
	if err := run(strings.NewReader(`{"cwd":"/repo","toolCall":{"name":"run_command","args":{"CommandLine":"gh pr merge 12"}}}`), &out); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(lastArgs, "abcdef1234567890") {
		t.Fatalf("expected resolved PR head SHA in args, got %v", lastArgs)
	}
	var agyResp map[string]string
	if err := json.Unmarshal(out.Bytes(), &agyResp); err != nil {
		t.Fatalf("invalid json %q: %v", out.String(), err)
	}
	if agyResp["decision"] != "deny" {
		t.Fatalf("expected deny, got %+v", agyResp)
	}

	// Antigravity PreToolUse allow when command is unrelated
	out.Reset()
	prevCalls := called
	if err := run(strings.NewReader(`{"cwd":"/repo","toolCall":{"name":"run_command","args":{"CommandLine":"npm test"}}}`), &out); err != nil {
		t.Fatal(err)
	}
	if called != prevCalls || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("expected fast allow, got called=%d->%d out=%q", prevCalls, called, out.String())
	}
}

func TestSessionStartAndAntigravityPreInvocation(t *testing.T) {
	origRunner := jiguRunner
	origDir := agyMarkerDir
	defer func() {
		jiguRunner = origRunner
		agyMarkerDir = origDir
	}()
	agyMarkerDir = t.TempDir()

	calls := 0
	jiguRunner = func(cwd string, args []string) (int, string, string, error) {
		calls++
		if strings.HasSuffix(cwd, "non-git") {
			return 0, "", "", nil
		}
		return 0, "jigu: configured (gates=unit) | branch=main no active run | next: jigu gate", "", nil
	}

	// Claude/Codex SessionStart
	var out bytes.Buffer
	if err := run(strings.NewReader(`{"hook_event_name":"SessionStart","cwd":"/repo"}`), &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"additionalContext":"jigu: configured`) {
		t.Fatalf("expected additionalContext, got %q", out.String())
	}

	// Antigravity PreInvocation injects once per conversation+cwd
	out.Reset()
	first := `{"hookEventName":"PreInvocation","conversationId":"conv-1","invocationNum":1,"cwd":"` + filepath.ToSlash("/repo") + `"}`
	if err := run(strings.NewReader(first), &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"systemMessage":"jigu: configured`) {
		t.Fatalf("expected systemMessage on first invocation, got %q", out.String())
	}

	out.Reset()
	second := `{"hookEventName":"PreInvocation","conversationId":"conv-1","invocationNum":2,"cwd":"` + filepath.ToSlash("/repo") + `"}`
	if err := run(strings.NewReader(second), &out); err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected deduplicated empty object on second invocation, got %q", out.String())
	}

	// Non-git directory caches marker even on empty brief so Node is not spawned every turn
	out.Reset()
	nonGit1 := `{"hookEventName":"PreInvocation","conversationId":"conv-nongit","invocationNum":1,"cwd":"/non-git"}`
	if err := run(strings.NewReader(nonGit1), &out); err != nil {
		t.Fatal(err)
	}
	nonGit2 := `{"hookEventName":"PreInvocation","conversationId":"conv-nongit","invocationNum":2,"cwd":"/non-git"}`
	if err := run(strings.NewReader(nonGit2), &out); err != nil {
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatalf("expected 3 total jigu calls (1 SessionStart + 1 repo PreInvocation + 1 non-git PreInvocation), got %d", calls)
	}
}
