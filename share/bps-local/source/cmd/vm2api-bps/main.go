// vm2api-bps embeds the pinned BPS bridge behind authenticated account-local IPC.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/sunboyzoey/GPT-BPS/internal/auth"
	"github.com/sunboyzoey/GPT-BPS/internal/proxy"
)

type config struct {
	Socket   string `json:"socket_path"`
	Auth     string `json:"auth_path"`
	Token    string `json:"internal_token"`
	Proxy    string `json:"proxy_url"`
	Identity string `json:"identity"`
}
type loginView struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	URL    string `json:"url,omitempty"`
	Code   string `json:"code,omitempty"`
}
type gateway struct {
	cfg    config
	bridge func() (http.Handler, error)
	mu     sync.Mutex
	login  loginView
	cancel context.CancelFunc
}

func jsonReply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func reject(w http.ResponseWriter, status int, code string) {
	jsonReply(w, status, map[string]any{"ok": false, "error": map[string]string{"code": code, "message": code}})
}
func nonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func newGateway(cfg config, bridge func() (http.Handler, error)) *gateway {
	g := &gateway{cfg: cfg, bridge: bridge}
	if bridge == nil {
		var server *proxy.Server
		var bridgeMu sync.Mutex
		g.bridge = func() (http.Handler, error) {
			store, err := auth.Load(cfg.Auth)
			if err != nil {
				return nil, err
			}
			_, account, err := store.Credentials()
			if err != nil || account == "" {
				return nil, errors.New("bps_credentials_unavailable")
			}
			bridgeMu.Lock()
			defer bridgeMu.Unlock()
			if server == nil {
				server, err = proxy.New(proxy.Config{ProxyURL: cfg.Proxy, UpstreamTransport: "ws", Verbose: false}, store)
			}
			if err != nil {
				return nil, err
			}
			// Share only replay/transport state. Each request owns its credential snapshot.
			handler := server.WithCredentials(store)
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				scope := sha256.Sum256([]byte(account + "\x00" + r.Header.Get("session_id")))
				r.Header.Set("session_id", hex.EncodeToString(scope[:]))
				handler.ServeHTTP(w, r)
			}), nil
		}
	}
	return g
}
func validDocument(document map[string]any) bool {
	if document == nil || document["OPENAI_API_KEY"] != nil {
		return false
	}
	source := document
	if nested, ok := document["tokens"].(map[string]any); ok {
		if document["access_token"] != nil {
			return false
		}
		source = nested
	}
	token, ok := source["access_token"].(string)
	if !ok || len(token) == 0 || len(token) > 16384 || strings.ContainsAny(token, " \t\r\n\x00\x7f") {
		return false
	}
	for _, field := range []string{"refresh_token", "id_token", "account_id"} {
		if value, exists := source[field]; exists {
			text, ok := value.(string)
			if !ok || len(text) > 32768 || strings.ContainsAny(text, "\r\n\x00") {
				return false
			}
		}
	}
	return true
}
func (g *gateway) importCredential(document map[string]any) error {
	if !validDocument(document) {
		return errors.New("invalid_bps_credential")
	}
	if err := os.MkdirAll(filepath.Dir(g.cfg.Auth), 0700); err != nil {
		return err
	}
	tmp := g.cfg.Auth + ".import-" + nonce()
	defer os.Remove(tmp)
	raw, err := json.Marshal(document)
	if err != nil {
		return err
	}
	if err = os.WriteFile(tmp, raw, 0600); err != nil {
		return err
	}
	store, err := auth.Load(tmp)
	if err != nil {
		return err
	}
	_, account, err := store.Credentials()
	if err != nil {
		return err
	}
	if account == "" {
		return errors.New("bps_account_id_missing")
	}
	return os.Rename(tmp, g.cfg.Auth)
}
func invalidRequest(body map[string]any) bool {
	if body == nil || body["previous_response_id"] != nil {
		return true
	}
	model, ok := body["model"].(string)
	if !ok || strings.TrimSpace(model) == "" {
		return true
	}
	if tools, exists := body["tools"]; exists {
		entries, ok := tools.([]any)
		if !ok {
			return true
		}
		for _, entry := range entries {
			tool, ok := entry.(map[string]any)
			if !ok || tool["type"] != "function" {
				return true
			}
		}
	}
	var inline func(any) bool
	inline = func(value any) bool {
		switch v := value.(type) {
		case map[string]any:
			if v["type"] == "input_image" || v["type"] == "image_url" {
				image, _ := v["image_url"].(string)
				if nested, ok := v["image_url"].(map[string]any); ok {
					image, _ = nested["url"].(string)
				}
				if !strings.HasPrefix(image, "https://") {
					return true
				}
			}
			for _, child := range v {
				if inline(child) {
					return true
				}
			}
		case []any:
			for _, child := range v {
				if inline(child) {
					return true
				}
			}
		}
		return false
	}
	return inline(body["input"])
}
func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if g.cfg.Token == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Kin-Internal-Token")), []byte(g.cfg.Token)) != 1 {
		reject(w, 401, "internal_auth_failed")
		return
	}
	if r.Method == "GET" && r.URL.Path == "/internal/health" {
		store, err := auth.Load(g.cfg.Auth)
		ready := false
		if err == nil {
			_, _, err = store.Credentials()
			ready = err == nil
		}
		g.mu.Lock()
		login := g.login
		g.mu.Unlock()
		jsonReply(w, 200, map[string]any{"ok": true, "backend": "bps", "identity": g.cfg.Identity, "credential_ready": ready, "login": login})
		return
	}
	if r.Method == "POST" && r.URL.Path == "/internal/bps/login/start" {
		g.startLogin(w, r)
		return
	}
	if r.Method == "POST" && r.URL.Path == "/internal/bps/login/cancel" {
		g.mu.Lock()
		if g.cancel != nil {
			g.cancel()
			g.cancel = nil
			g.login = loginView{ID: g.login.ID, Status: "cancelled"}
		}
		g.mu.Unlock()
		jsonReply(w, 200, map[string]bool{"ok": true})
		return
	}
	if r.Method == "PUT" && r.URL.Path == "/internal/bps/credential" {
		var document map[string]any
		err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&document)
		if err != nil {
			reject(w, 400, "invalid_bps_credential")
			return
		}
		g.mu.Lock()
		if g.cancel != nil {
			g.mu.Unlock()
			reject(w, 409, "bps_login_in_progress")
			return
		}
		err = g.importCredential(document)
		g.mu.Unlock()
		if err != nil {
			reject(w, 400, "invalid_bps_credential")
			return
		}
		jsonReply(w, 200, map[string]bool{"ok": true, "imported": true})
		return
	}
	if r.Method != "POST" || r.URL.Path != "/internal/v1/codex/responses" {
		reject(w, 404, "not_found")
		return
	}
	var envelope struct {
		Body    map[string]any `json:"body"`
		Session struct {
			ID     string `json:"session_id"`
			Caller string `json:"caller_scope"`
		} `json:"session"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(&envelope); err != nil || invalidRequest(envelope.Body) {
		reject(w, 400, "bps_requires_full_context_and_client_tools")
		return
	}
	handler, err := g.bridge()
	if err != nil {
		reject(w, 401, "bps_credentials_unavailable")
		return
	}
	raw, err := json.Marshal(envelope.Body)
	if err != nil {
		reject(w, 400, "invalid_request")
		return
	}
	request, err := http.NewRequestWithContext(r.Context(), "POST", "http://localhost/v1/responses", bytes.NewReader(raw))
	if err != nil {
		reject(w, 400, "invalid_request")
		return
	}
	request.Header.Set("Content-Type", "application/json")
	// Hash trusted internal session metadata; never forward client authentication headers.
	// Without a session, use a fresh scope rather than merging unrelated conversations.
	session := envelope.Session.ID
	if session == "" {
		session = nonce()
	}
	scopeRaw, _ := json.Marshal([]string{envelope.Session.Caller, session})
	scope := sha256.Sum256(scopeRaw)
	request.Header.Set("session_id", hex.EncodeToString(scope[:]))
	// The client never selects credential, account, upstream URL or internal headers.
	handler.ServeHTTP(w, request)
}

func (g *gateway) startLogin(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	if g.cancel != nil {
		g.mu.Unlock()
		reject(w, 409, "bps_login_in_progress")
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	id := nonce()
	g.cancel = cancel
	g.login = loginView{ID: id, Status: "starting"}
	g.mu.Unlock()
	prompt := make(chan loginView, 1)
	go func() {
		defer cancel()
		client, err := auth.NewDeviceClient(g.cfg.Proxy)
		if err == nil {
			var creds *auth.DeviceCredentials
			// Do not expose credentials in IPC responses or logs.
			result, e := client.Login(ctx, func(p auth.DevicePrompt) error {
				g.mu.Lock()
				defer g.mu.Unlock()
				if g.login.ID != id || ctx.Err() != nil {
					return context.Canceled
				}
				g.login = loginView{ID: id, Status: "pending", URL: p.URL, Code: p.UserCode}
				select {
				case prompt <- g.login:
				default:
				}
				return nil
			})
			err = e
			creds = result
			if err == nil {
				raw, e := json.Marshal(creds)
				err = e
				if err == nil {
					var document map[string]any
					err = json.Unmarshal(raw, &document)
					g.mu.Lock()
					if ctx.Err() != nil || g.login.ID != id {
						err = context.Canceled
					}
					if err == nil {
						err = g.importCredential(document)
					}
					g.mu.Unlock()
				}
			}
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.login.ID != id || g.login.Status == "cancelled" {
			return
		}
		status := "completed"
		if err != nil {
			status = "failed"
		}
		g.login = loginView{ID: id, Status: status}
		g.cancel = nil
	}()
	select {
	case view := <-prompt:
		jsonReply(w, 200, map[string]any{"ok": true, "login": view})
	case <-r.Context().Done():
		cancel()
	case <-time.After(35 * time.Second):
		cancel()
		reject(w, 502, "bps_login_start_failed")
	}
}

func run(cfg config) error {
	if cfg.Token == "" || cfg.Proxy != "http://127.0.0.1:18991" || cfg.Socket == "" || cfg.Auth == "" {
		return errors.New("invalid BPS runtime configuration")
	}
	if st, err := os.Lstat(cfg.Socket); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return errors.New("BPS IPC path is not a socket")
		}
		conn, e := net.DialTimeout("unix", cfg.Socket, 500*time.Millisecond)
		if e == nil {
			_ = conn.Close()
			return errors.New("BPS IPC is already active")
		}
		if !errors.Is(e, syscall.ECONNREFUSED) {
			return errors.New("cannot verify stale BPS IPC")
		}
		if err = os.Remove(cfg.Socket); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	listener, err := net.Listen("unix", cfg.Socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	if err = os.Chmod(cfg.Socket, 0600); err != nil {
		return err
	}
	g := newGateway(cfg, nil)
	server := &http.Server{Handler: g, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		g.mu.Lock()
		if g.cancel != nil {
			g.cancel()
		}
		g.mu.Unlock()
		shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
func main() {
	file := flag.String("config", "", "account runtime config")
	flag.Parse()
	raw, err := os.ReadFile(*file)
	if err != nil {
		log.Fatal("BPS config unavailable")
	}
	var cfg config
	if json.Unmarshal(raw, &cfg) != nil {
		log.Fatal("BPS config invalid")
	}
	if err = run(cfg); err != nil && !errors.Is(err, io.EOF) {
		log.Fatal("BPS runtime unavailable")
	}
}
