package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestGatewayAuthenticatesAndUnwrapsWithoutLeakingEnvelope(t *testing.T) {
	cfg := config{Token: "isolated-secret", Auth: filepath.Join(t.TempDir(), "oauth.json"), Proxy: "http://127.0.0.1:18991"}
	var got map[string]any
	bridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/responses" {
			t.Error(r.URL.Path)
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("inbound credential leaked")
		}
		if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
			t.Error(err)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"type\":\"response.completed\",\"response\":{\"id\":\"bps-test\",\"status\":\"completed\",\"output\":[]}}\n\n"))
	})
	g := newGateway(cfg, func() (http.Handler, error) { return bridge, nil })
	for _, token := range []string{"", "incorrect", "isolated-secret"} {
		r := httptest.NewRequest("POST", "/internal/v1/codex/responses", strings.NewReader(`{"body":{"model":"gpt-test","input":"hello","stream":true},"headers":{"authorization":"must-not-leak"}}`))
		r.Header.Set("X-Kin-Internal-Token", token)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if token != cfg.Token {
			if w.Code != 401 {
				t.Error(w.Code)
			}
			continue
		}
		if w.Code != 200 || !strings.Contains(w.Body.String(), "response.completed") {
			t.Error(w.Code, w.Body.String())
		}
	}
	if got["model"] != "gpt-test" || got["body"] != nil || got["headers"] != nil {
		t.Error(got)
	}
}

func TestImportIsIndependentAndRejectsBadCredentials(t *testing.T) {
	cfg := config{Token: "test", Auth: filepath.Join(t.TempDir(), "oauth.json"), Proxy: "http://127.0.0.1:18991"}
	g := newGateway(cfg, nil)
	for _, sample := range []struct {
		body   string
		status int
	}{
		{`{"OPENAI_API_KEY":"not-oauth"}`, 400},
		{`{"access_token":"bad\nheader"}`, 400},
		{`{"access_token":"opaque","account_id":"fixture","expires_at":"2020-01-01T00:00:00Z"}`, 400},
		{`{"access_token":"opaque","account_id":"fixture","expires_at":"2099-01-01T00:00:00Z"}`, 200},
	} {
		r := httptest.NewRequest("PUT", "/internal/bps/credential", strings.NewReader(sample.body))
		r.Header.Set("X-Kin-Internal-Token", cfg.Token)
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		if w.Code != sample.status {
			t.Errorf("%d want %d: %s", w.Code, sample.status, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "opaque") {
			t.Error("token leaked in response")
		}
	}
}

func TestCancellationFlowsToUpstream(t *testing.T) {
	cfg := config{Token: "test"}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	g := newGateway(cfg, func() (http.Handler, error) {
		return http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			if r.Context().Err() == nil {
				t.Error("lost cancellation")
			}
		}), nil
	})
	r := httptest.NewRequest("POST", "/internal/v1/codex/responses", strings.NewReader(`{"body":{"model":"gpt-test","input":"hi"}}`)).WithContext(ctx)
	r.Header.Set("X-Kin-Internal-Token", cfg.Token)
	g.ServeHTTP(httptest.NewRecorder(), r)
}

func TestReplayScopeIsStableAndIsolatedByCaller(t *testing.T) {
	var scopes []string
	g := newGateway(config{Token: "fixture"}, func() (http.Handler, error) {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			scopes = append(scopes, r.Header.Get("session_id"))
		}), nil
	})
	for _, caller := range []string{"key:a", "key:b", "key:a"} {
		body := map[string]any{"body": map[string]any{"model": "fixture", "input": "hi"}, "session": map[string]any{"session_id": "same-client-id", "caller_scope": caller}}
		raw, _ := json.Marshal(body)
		r := httptest.NewRequest("POST", "/internal/v1/codex/responses", strings.NewReader(string(raw)))
		r.Header.Set("X-Kin-Internal-Token", "fixture")
		g.ServeHTTP(httptest.NewRecorder(), r)
	}
	if len(scopes[0]) != 64 || scopes[0] == scopes[1] || scopes[0] != scopes[2] {
		t.Fatal("replay scopes are not isolated", scopes)
	}
}
