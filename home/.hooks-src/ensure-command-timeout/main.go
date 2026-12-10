// ensure-command-timeoutはAntigravityのPreToolUseフック。
// IsDaemon以外のrun_commandでNotificationTimeoutSecondsが未指定のまま
// 無期限待機になるのを防ぐため、既定の通知タイムアウトを補完する。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const defaultNotificationTimeoutSeconds = 180

type hookInput struct {
	ToolCall *struct {
		Name string `json:"name"`
		Args struct {
			IsDaemon                   json.RawMessage `json:"IsDaemon"`
			NotificationTimeoutSeconds json.RawMessage `json:"NotificationTimeoutSeconds"`
		} `json:"args"`
	} `json:"toolCall"`
}

type hookOutput struct {
	Decision  string         `json:"decision"`
	Overwrite map[string]any `json:"overwrite,omitempty"`
}

func isTrue(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err == nil {
		return b
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return strings.EqualFold(strings.TrimSpace(s), "true")
	}
	return false
}

func hasPositiveTimeout(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	var n float64
	if err := json.Unmarshal(trimmed, &n); err == nil {
		return n > 0
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		return err == nil && v > 0
	}
	return false
}

func run(stdin io.Reader, stdout io.Writer) error {
	var call hookInput
	if err := json.NewDecoder(stdin).Decode(&call); err != nil {
		return fmt.Errorf("read tool call: %w", err)
	}

	out := hookOutput{Decision: "allow"}
	if call.ToolCall != nil && call.ToolCall.Name == "run_command" {
		if !isTrue(call.ToolCall.Args.IsDaemon) && !hasPositiveTimeout(call.ToolCall.Args.NotificationTimeoutSeconds) {
			out.Overwrite = map[string]any{
				"NotificationTimeoutSeconds": defaultNotificationTimeoutSeconds,
			}
		}
	}
	return json.NewEncoder(stdout).Encode(out)
}

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "ensure-command-timeout:", err)
		os.Exit(1)
	}
}
