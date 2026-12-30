package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func testServer(t *testing.T, groqReply string) (*server, *httptest.Server) {
	t.Helper()
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/audio/transcriptions") {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text": "হ্যালো কোরেক্স", "language": "bengali"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"message": map[string]any{"content": groqReply}}}})
	}))
	t.Cleanup(mock.Close)
	cfg := Config{
		Port: "0", GroqAPIKey: "test-key", GroqModel: "test-model",
		GroqVisionModel: "test-vision", GroqWhisperModel: "whisper-test",
		FirebaseProjectID: "aaa-corexai", RequireAuth: false,
		DataDir: t.TempDir(), ContextTokenBudget: 100000,
		Temperature: 0.7, SummaryEvery: 1000,
	}
	s2 := &server{cfg: cfg, groq: newGroqClient(cfg),
		memory:   newMemoryManager(cfg),
		verifier: newFirebaseVerifier(cfg.FirebaseProjectID),
		requests: map[string][]time.Time{}}
	s2.groq.baseURL = mock.URL
	return s2, mock
}

func postChat(t *testing.T, s *server, message string) map[string]any {
	t.Helper()
	body := strings.NewReader(`{"message":` + quoteJSON(message) + `,"history":[]}`)
	req := httptest.NewRequest("POST", "/api/chat", body)
	rec := httptest.NewRecorder()
	s.handleChat(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("chat status %d: %s", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func quoteJSON(s string) string {
	data, _ := json.Marshal(s)
	return string(data)
}

func TestChatReplyAndMemory(t *testing.T) {
	s, _ := testServer(t, "Hello! I remember you.")
	out := postChat(t, s, "আমার নাম আতিফ, মনে রাখো আমি ঢাকায় থাকি")
	if out["reply"] != "Hello! I remember you." {
		t.Fatalf("reply = %v", out["reply"])
	}
	mem := s.memory.load("anonymous", "")
	if mem.MessageCount != 2 {
		t.Fatalf("messageCount = %d, want 2", mem.MessageCount)
	}
	joined := strings.Join(mem.Facts, " | ")
	if !strings.Contains(joined, "আতিফ") {
		t.Fatalf("name fact not remembered: %s", joined)
	}
	if mem.Preferences["name"] == nil {
		t.Fatalf("name preference not saved: %v", mem.Preferences)
	}
	// Memory file really exists on disk (unlimited store).
	entries, _ := os.ReadDir(s.cfg.DataDir + "/memory")
	if len(entries) != 1 {
		t.Fatalf("memory files = %d, want 1", len(entries))
	}
}

func TestActionsBlockParsedAndRemoved(t *testing.T) {
	reply := "Opening YouTube.\n\n```corex-actions\n" +
		`{"mode":"assistant","actions":[{"type":"open_app","app":"YouTube","label":"Open YouTube"}],"remember":["Likes YouTube."]}` +
		"\n```"
	s, _ := testServer(t, reply)
	out := postChat(t, s, "YouTube খোলো")
	if out["reply"] != "Opening YouTube." {
		t.Fatalf("clean reply = %q", out["reply"])
	}
	if out["mode"] != "assistant" {
		t.Fatalf("mode = %v", out["mode"])
	}
	actions, _ := out["actions"].([]any)
	if len(actions) != 1 {
		t.Fatalf("actions = %v", out["actions"])
	}
	mem := s.memory.load("anonymous", "")
	if !strings.Contains(strings.Join(mem.Facts, "|"), "Likes YouTube") {
		t.Fatalf("remember fact missing: %v", mem.Facts)
	}
}

func TestVoicePreference(t *testing.T) {
	s, _ := testServer(t, "OK, speaking now.")
	out := postChat(t, s, "ভয়েসে উত্তর দাও")
	actions, _ := out["actions"].([]any)
	found := false
	for _, a := range actions {
		if m, ok := a.(map[string]any); ok && m["type"] == "speak" {
			found = true
		}
	}
	if !found {
		t.Fatalf("speak action missing: %v", out["actions"])
	}
}

func TestHealth(t *testing.T) {
	s, _ := testServer(t, "hi")
	req := httptest.NewRequest("GET", "/api/health", nil)
	rec := httptest.NewRecorder()
	s.handleHealth(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("health: %d %s", rec.Code, rec.Body.String())
	}
}

func TestBehaviourPromptHasMemory(t *testing.T) {
	prompt := behaviourPrompt("Facts:\n- The user's name is Atif.")
	for _, want := range []string{"CoreX AI", "Atif", "corex-actions", "WARNING"} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("prompt missing %q", want)
		}
	}
}
