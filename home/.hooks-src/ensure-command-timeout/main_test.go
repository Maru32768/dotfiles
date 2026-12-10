package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestRun(t *testing.T) {
	tests := []struct {
		name          string
		input         string
		wantOverwrite bool
		wantTimeout   int
	}{
		{
			name:          "missing timeout injects default",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","WaitMsBeforeAsync":5000}}}`,
			wantOverwrite: true,
			wantTimeout:   defaultNotificationTimeoutSeconds,
		},
		{
			name:          "explicit IsDaemon false and missing timeout injects default",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","IsDaemon":false}}}`,
			wantOverwrite: true,
			wantTimeout:   defaultNotificationTimeoutSeconds,
		},
		{
			name:          "zero timeout injects default",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","NotificationTimeoutSeconds":0}}}`,
			wantOverwrite: true,
			wantTimeout:   defaultNotificationTimeoutSeconds,
		},
		{
			name:          "negative timeout injects default",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","NotificationTimeoutSeconds":-5}}}`,
			wantOverwrite: true,
			wantTimeout:   defaultNotificationTimeoutSeconds,
		},
		{
			name:          "null timeout injects default",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","NotificationTimeoutSeconds":null}}}`,
			wantOverwrite: true,
			wantTimeout:   defaultNotificationTimeoutSeconds,
		},
		{
			name:          "positive timeout passes through",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","NotificationTimeoutSeconds":60}}}`,
			wantOverwrite: false,
		},
		{
			name:          "positive string timeout passes through",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm test","NotificationTimeoutSeconds":"90"}}}`,
			wantOverwrite: false,
		},
		{
			name:          "daemon command passes through without timeout",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm run dev","IsDaemon":true}}}`,
			wantOverwrite: false,
		},
		{
			name:          "daemon string true passes through",
			input:         `{"toolCall":{"name":"run_command","args":{"CommandLine":"npm run dev","IsDaemon":"true"}}}`,
			wantOverwrite: false,
		},
		{
			name:          "other tool passes through",
			input:         `{"toolCall":{"name":"edit_file","args":{"Path":"foo.go"}}}`,
			wantOverwrite: false,
		},
		{
			name:          "missing toolCall passes through",
			input:         `{}`,
			wantOverwrite: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if err := run(strings.NewReader(tc.input), &out); err != nil {
				t.Fatalf("run returned error: %v", err)
			}
			var got struct {
				Decision  string         `json:"decision"`
				Overwrite map[string]any `json:"overwrite"`
			}
			if err := json.Unmarshal(out.Bytes(), &got); err != nil {
				t.Fatalf("invalid json output %q: %v", out.String(), err)
			}
			if got.Decision != "allow" {
				t.Fatalf("decision = %q, want allow", got.Decision)
			}
			if !tc.wantOverwrite {
				if len(got.Overwrite) != 0 {
					t.Fatalf("unexpected overwrite: %#v", got.Overwrite)
				}
				return
			}
			v, ok := got.Overwrite["NotificationTimeoutSeconds"].(float64)
			if !ok || int(v) != tc.wantTimeout {
				t.Fatalf("overwrite NotificationTimeoutSeconds = %#v, want %d", got.Overwrite["NotificationTimeoutSeconds"], tc.wantTimeout)
			}
		})
	}
}

func TestRunInvalidJSON(t *testing.T) {
	var out bytes.Buffer
	if err := run(strings.NewReader("{bad"), &out); err == nil {
		t.Fatal("expected error on invalid JSON")
	}
}
