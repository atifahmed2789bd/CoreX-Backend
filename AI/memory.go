package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// ============================================================
// memory.go — unlimited long-term memory.
//
// Every message is kept forever (nothing is deleted by the
// backend), facts and preferences are kept with it, and old
// conversation is compressed into a running summary that travels
// with each request. So the AI remembers everything, while each
// request still fits the model's context window.
//
// Storage: Firestore (tied to the user's Google account, using
// the login token the app already sends) when available, with a
// local JSON file store as fallback so the backend always works.
// ============================================================

type ChatMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
	TS   int64  `json:"ts,omitempty"`
}

type UserMemory struct {
	UID             string         `json:"uid"`
	Facts           []string       `json:"facts"`
	Preferences     map[string]any `json:"preferences"`
	Summary         string         `json:"summary"`
	Messages        []ChatMessage  `json:"messages"` // recent window when loaded
	MessageCount    int            `json:"messageCount"`
	SummarizedCount int            `json:"summarizedCount"`
	UpdatedAt       int64          `json:"updatedAt"`
	Store           string         `json:"-"` // "firestore" or "local"
}

func (m *UserMemory) addFacts(facts []string) {
	seen := map[string]bool{}
	for _, f := range m.Facts {
		seen[strings.ToLower(strings.TrimSpace(f))] = true
	}
	for _, f := range facts {
		f = strings.TrimSpace(f)
		if f == "" || seen[strings.ToLower(f)] {
			continue
		}
		seen[strings.ToLower(f)] = true
		m.Facts = append(m.Facts, f)
	}
}

// memoryBlock renders summary + facts + preferences for the prompt.
func (m *UserMemory) memoryBlock() string {
	var parts []string
	if strings.TrimSpace(m.Summary) != "" {
		parts = append(parts, "Long-term summary:\n"+strings.TrimSpace(m.Summary))
	}
	if len(m.Facts) > 0 {
		parts = append(parts, "Facts:\n- "+strings.Join(m.Facts, "\n- "))
	}
	if len(m.Preferences) > 0 {
		keys := make([]string, 0, len(m.Preferences))
		for k := range m.Preferences {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var lines []string
		for _, k := range keys {
			lines = append(lines, fmt.Sprintf("- %s: %v", k, m.Preferences[k]))
		}
		parts = append(parts, "Preferences:\n"+strings.Join(lines, "\n"))
	}
	return strings.Join(parts, "\n\n")
}

// ---------- local file store (fallback, always works) ----------

type localStore struct {
	dir string
	mu  sync.Mutex
}

func (s *localStore) path(uid string) string {
	safe := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			(r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, uid)
	return filepath.Join(s.dir, "memory", safe+".json")
}

func (s *localStore) load(uid string) (*UserMemory, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	mem := &UserMemory{UID: uid, Preferences: map[string]any{}, Store: "local"}
	data, err := os.ReadFile(s.path(uid))
	if err != nil {
		if os.IsNotExist(err) {
			return mem, nil
		}
		return mem, err
	}
	if err := json.Unmarshal(data, mem); err != nil {
		return mem, err
	}
	if mem.Preferences == nil {
		mem.Preferences = map[string]any{}
	}
	mem.Store = "local"
	return mem, nil
}

func (s *localStore) save(mem *UserMemory) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	mem.UpdatedAt = time.Now().UnixMilli()
	if err := os.MkdirAll(filepath.Dir(s.path(mem.UID)), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(mem, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path(mem.UID) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path(mem.UID))
}

// ---------- memory manager ----------

type memoryManager struct {
	cfg   Config
	local *localStore
	fs    *firestoreStore
}

func newMemoryManager(cfg Config) *memoryManager {
	return &memoryManager{
		cfg:   cfg,
		local: &localStore{dir: cfg.DataDir},
		fs:    newFirestoreStore(cfg.FirebaseProjectID),
	}
}

// load reads the user's memory. Firestore first (cloud, tied to
// the Google account); local file if Firestore is unavailable.
func (mm *memoryManager) load(uid, idToken string) *UserMemory {
	if idToken != "" && mm.fs != nil {
		if mem, err := mm.fs.load(uid, idToken); err == nil {
			return mem
		}
	}
	mem, _ := mm.local.load(uid)
	return mem
}

// saveTurn stores one user+assistant exchange and any new
// facts/preferences, in the same store the memory came from.
func (mm *memoryManager) saveTurn(mem *UserMemory, idToken string, turn []ChatMessage) {
	now := time.Now().UnixMilli()
	for i := range turn {
		if turn[i].TS == 0 {
			turn[i].TS = now + int64(i)
		}
	}
	mem.Messages = append(mem.Messages, turn...)
	mem.MessageCount += len(turn)
	if mem.Store == "firestore" && idToken != "" && mm.fs != nil {
		if err := mm.fs.save(mem, idToken, turn); err == nil {
			return
		}
		mem.Store = "local"
	}
	_ = mm.local.save(mem)
}

// saveMeta stores facts/preferences/summary without new messages.
func (mm *memoryManager) saveMeta(mem *UserMemory, idToken string) {
	if mem.Store == "firestore" && idToken != "" && mm.fs != nil {
		if err := mm.fs.save(mem, idToken, nil); err == nil {
			return
		}
		mem.Store = "local"
	}
	_ = mm.local.save(mem)
}

func (mm *memoryManager) clear(uid, idToken string) {
	mem := &UserMemory{UID: uid, Preferences: map[string]any{}, Store: "local"}
	if idToken != "" && mm.fs != nil {
		if err := mm.fs.clear(uid, idToken); err == nil {
			mem.Store = "firestore"
		}
	}
	_ = mm.local.save(mem)
}

// estimateTokens is a rough token count (Bengali text is denser
// than English, so chars/3 is a safe over-estimate).
func estimateTokens(text string) int {
	return len([]rune(text))/3 + 1
}

// buildContext assembles the messages for one request: stored
// memory + the history the app sent (de-duplicated) + the new
// message, trimmed from the oldest end to fit the token budget.
// The budget is generous by design — the backend does not ration
// tokens; only the model's own context window is the limit.
func buildContext(mem *UserMemory, appHistory []ChatMessage,
	current string, budget int) []ChatMessage {

	seen := map[string]bool{}
	var merged []ChatMessage
	add := func(m ChatMessage) {
		if strings.TrimSpace(m.Text) == "" {
			return
		}
		if m.Role != "user" && m.Role != "assistant" {
			return
		}
		key := m.Role + "\x00" + m.Text
		if seen[key] {
			return
		}
		seen[key] = true
		merged = append(merged, m)
	}
	for _, m := range mem.Messages {
		add(m)
	}
	for _, m := range appHistory {
		add(m)
	}
	// The current message may already be in the app history.
	currentKey := "user\x00" + current
	if !seen[currentKey] {
		merged = append(merged, ChatMessage{Role: "user", Text: current})
	} else {
		// Move it to the end so it is the last thing the model sees.
		for i, m := range merged {
			if m.Role == "user" && m.Text == current {
				merged = append(append(merged[:i], merged[i+1:]...), m)
				break
			}
		}
	}
	if budget <= 0 {
		return merged
	}
	total := 0
	for _, m := range merged {
		total += estimateTokens(m.Text)
	}
	for total > budget && len(merged) > 1 {
		total -= estimateTokens(merged[0].Text)
		merged = merged[1:]
	}
	return merged
}
