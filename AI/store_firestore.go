package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// ============================================================
// store_firestore.go — cloud memory in Firestore, tied to the
// user's Google account. The backend uses the login token the
// app already sends, so no service-account key is needed and
// each user can only ever reach their own memory.
//
// Layout:
//   users/{uid}/corex/memory            facts, preferences,
//                                       summary, counters
//   users/{uid}/corex/memory/messages/  every message, forever
// If Firestore rules do not allow this yet, memory.go falls back
// to the local file store automatically.
// ============================================================

type firestoreStore struct {
	projectID string
	client    *http.Client
}

func newFirestoreStore(projectID string) *firestoreStore {
	if projectID == "" {
		return nil
	}
	return &firestoreStore{projectID: projectID,
		client: &http.Client{Timeout: 15 * time.Second}}
}

func (s *firestoreStore) docURL(uid string) string {
	return fmt.Sprintf(
		"https://firestore.googleapis.com/v1/projects/%s/databases/(default)/documents/users/%s/corex/memory",
		s.projectID, url.PathEscape(uid))
}

func (s *firestoreStore) do(method, rawURL, token string, body any) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, rawURL, reader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return resp.StatusCode, data, err
}

// Firestore REST value encoding helpers.
func fsString(v string) map[string]any { return map[string]any{"stringValue": v} }
func fsInt(v int64) map[string]any {
	return map[string]any{"integerValue": strconv.FormatInt(v, 10)}
}
func fsStrings(values []string) map[string]any {
	items := []any{}
	for _, v := range values {
		items = append(items, fsString(v))
	}
	return map[string]any{"arrayValue": map[string]any{"values": items}}
}
func fsValue(v any) map[string]any {
	switch t := v.(type) {
	case string:
		return fsString(t)
	case bool:
		return map[string]any{"booleanValue": t}
	case float64:
		return map[string]any{"doubleValue": t}
	case int:
		return fsInt(int64(t))
	default:
		data, _ := json.Marshal(t)
		return fsString(string(data))
	}
}
func readString(fields map[string]any, key string) string {
	if f, ok := fields[key].(map[string]any); ok {
		if v, ok := f["stringValue"].(string); ok {
			return v
		}
	}
	return ""
}
func readInt(fields map[string]any, key string) int {
	if f, ok := fields[key].(map[string]any); ok {
		if v, ok := f["integerValue"].(string); ok {
			n, _ := strconv.Atoi(v)
			return n
		}
	}
	return 0
}
func readStrings(fields map[string]any, key string) []string {
	var out []string
	f, ok := fields[key].(map[string]any)
	if !ok {
		return out
	}
	arr, ok := f["arrayValue"].(map[string]any)
	if !ok {
		return out
	}
	values, _ := arr["values"].([]any)
	for _, item := range values {
		if m, ok := item.(map[string]any); ok {
			if v, ok := m["stringValue"].(string); ok {
				out = append(out, v)
			}
		}
	}
	return out
}

func (s *firestoreStore) load(uid, token string) (*UserMemory, error) {
	mem := &UserMemory{UID: uid, Preferences: map[string]any{}, Store: "firestore"}
	status, data, err := s.do("GET", s.docURL(uid), token, nil)
	if err != nil {
		return nil, err
	}
	if status == http.StatusNotFound {
		return mem, nil // first time: empty memory
	}
	if status != http.StatusOK {
		return nil, fmt.Errorf("firestore load: status %d", status)
	}
	var doc struct {
		Fields map[string]any `json:"fields"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, err
	}
	mem.Summary = readString(doc.Fields, "summary")
	mem.Facts = readStrings(doc.Fields, "facts")
	mem.MessageCount = readInt(doc.Fields, "messageCount")
	mem.SummarizedCount = readInt(doc.Fields, "summarizedCount")
	if prefsJSON := readString(doc.Fields, "preferences"); prefsJSON != "" {
		_ = json.Unmarshal([]byte(prefsJSON), &mem.Preferences)
	}
	// Recent messages, newest first, then flip to oldest-first.
	listURL := s.docURL(uid) + "/messages?orderBy=ts%20desc&pageSize=300"
	status, data, err = s.do("GET", listURL, token, nil)
	if err == nil && status == http.StatusOK {
		var list struct {
			Documents []struct {
				Fields map[string]any `json:"fields"`
			} `json:"documents"`
		}
		if json.Unmarshal(data, &list) == nil {
			for i := len(list.Documents) - 1; i >= 0; i-- {
				f := list.Documents[i].Fields
				mem.Messages = append(mem.Messages, ChatMessage{
					Role: readString(f, "role"),
					Text: readString(f, "text"),
					TS:   int64(readInt(f, "ts")),
				})
			}
		}
	}
	if mem.MessageCount < len(mem.Messages) {
		mem.MessageCount = len(mem.Messages)
	}
	return mem, nil
}

func (s *firestoreStore) save(mem *UserMemory, token string, turn []ChatMessage) error {
	for _, m := range turn {
		body := map[string]any{"fields": map[string]any{
			"role": fsString(m.Role),
			"text": fsString(m.Text),
			"ts":   fsInt(m.TS),
		}}
		status, _, err := s.do("POST", s.docURL(mem.UID)+"/messages", token, body)
		if err != nil || status >= 300 {
			return fmt.Errorf("firestore message save: status %d", status)
		}
	}
	prefsJSON, _ := json.Marshal(mem.Preferences)
	fields := map[string]any{
		"summary":         fsString(mem.Summary),
		"facts":           fsStrings(mem.Facts),
		"preferences":     fsString(string(prefsJSON)),
		"messageCount":    fsInt(int64(mem.MessageCount)),
		"summarizedCount": fsInt(int64(mem.SummarizedCount)),
		"updatedAt":       fsInt(time.Now().UnixMilli()),
	}
	status, _, err := s.do("PATCH", s.docURL(mem.UID), token,
		map[string]any{"fields": fields})
	if err != nil || status >= 300 {
		return fmt.Errorf("firestore memory save: status %d", status)
	}
	return nil
}

func (s *firestoreStore) clear(uid, token string) error {
	// Clear the memory document; message documents are left for
	// the user to delete in Firebase console if they want, but
	// counters reset so the AI starts fresh.
	empty := &UserMemory{UID: uid, Preferences: map[string]any{}}
	return s.save(empty, token, nil)
}
