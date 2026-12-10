package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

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
			name:    "plain git push",
			cmd:     "git push",
			baseCwd: repoDir,
			want:    []guardRequest{{Action: "push", Cwd: repoDir}},
		},
		{
			name:    "git -C push to master with no-verify",
			cmd:     `git -C "` + otherDir + `" push --no-verify origin HEAD:master`,
			baseCwd: repoDir,
			want:    []guardRequest{{Action: "push", Cwd: otherDir, Ref: "master", NoVerify: true}},
		},
		{
			name:    "cd then git push feature branch",
			cmd:     `cd "` + subDir + `" && git push -u origin feat/demo`,
			baseCwd: repoDir,
			want:    []guardRequest{{Action: "push", Cwd: subDir, Ref: "feat/demo"}},
		},
		{
			name:    "dry-run and branch delete are ignored",
			cmd:     "git push --dry-run origin main; git push origin :old-branch; git push --delete origin old",
			baseCwd: repoDir,
			want:    nil,
		},
		{
			name:    "gh pr ready and merge",
			cmd:     "gh pr ready 42 && gh pr merge 42 --squash",
			baseCwd: repoDir,
			want: []guardRequest{
				{Action: "pr-ready", Cwd: repoDir},
				{Action: "pr-merge", Cwd: repoDir},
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

func TestPreToolUseClaudeAndAntigravity(t *testing.T) {
	orig := jiguRunner
	defer func() { jiguRunner = orig }()

	called := 0
	jiguRunner = func(cwd string, args []string) (int, string, string, error) {
		called++
		return 1, `{"ok":false,"reason":"no_verified_run_for_tree:deadbeef","next":"jigu gate"}`, "", nil
	}

	// Non-matching command never invokes jigu
	var out bytes.Buffer
	if err := run(strings.NewReader(`{"tool_name":"Bash","cwd":"/repo","tool_input":{"command":"git status"}}`), &out); err != nil {
		t.Fatal(err)
	}
	if called != 0 || out.Len() != 0 {
		t.Fatalf("expected no call and empty output, got called=%d out=%q", called, out.String())
	}

	// Claude Code PreToolUse deny
	out.Reset()
	if err := run(strings.NewReader(`{"tool_name":"Bash","cwd":"/repo","tool_input":{"command":"git push origin main"}}`), &out); err != nil {
		t.Fatal(err)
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
	if !strings.Contains(claudeResp.HookSpecificOutput.PermissionDecisionReason, "Next: jigu gate") {
		t.Fatalf("missing next command in %q", claudeResp.HookSpecificOutput.PermissionDecisionReason)
	}

	// Antigravity PreToolUse deny
	out.Reset()
	if err := run(strings.NewReader(`{"cwd":"/repo","toolCall":{"name":"run_command","args":{"CommandLine":"gh pr merge 12"}}}`), &out); err != nil {
		t.Fatal(err)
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
	if calls != 2 {
		t.Fatalf("expected 2 total jigu calls (1 SessionStart + 1 PreInvocation), got %d", calls)
	}
}
