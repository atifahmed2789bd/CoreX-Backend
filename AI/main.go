package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ============================================================
// CoreX AI backend — complete AI backend in this one AI/ folder.
//
//   main.go            server + routes (this file)
//   ai_ans.go          how the AI behaves (personality, modes,
//                      permissions, memory rules, phone actions)
//   memory.go          unlimited long-term memory
//   store_firestore.go cloud memory tied to the Google account
//   groq.go            Groq chat + Whisper voice analysis
//   auth.go            Firebase login token verification
//   config.go          environment settings
//
// The app talks to it by putting this server's address in
// backend.url in app/chat-receiver.josn (and leaving api.key
// empty, so the key lives only on the server).
// ============================================================

type server struct {
	cfg      Config
	groq     *groqClient
	memory   *memoryManager
	verifier *firebaseVerifier

	mu       sync.Mutex
	requests map[string][]time.Time
}

func main() {
	cfg := loadConfig()
	s := &server{
		cfg:      cfg,
		groq:     newGroqClient(cfg),
		memory:   newMemoryManager(cfg),
		verifier: newFirebaseVerifier(cfg.FirebaseProjectID),
		requests: map[string][]time.Time{},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleRoot)
	mux.HandleFunc("/healthz", s.handleHealth)
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/chat", s.handleChat)
	mux.HandleFunc("/api/transcribe", s.handleTranscribe)
	mux.HandleFunc("/api/memory", s.handleMemory)
	mux.HandleFunc("/api/history", s.handleHistory)

	addr := ":" + cfg.Port
	log.Printf("CoreX AI backend listening on %s (model %s, auth required: %v)",
		addr, cfg.GroqModel, cfg.RequireAuth)
	if cfg.GroqAPIKey == "" {
		log.Printf("WARNING: GROQ_API_KEY is not set — replies will fail until it is added")
	}
	log.Fatal(http.ListenAndServe(addr, cors(mux)))
}

func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"error": message})
}

// authenticate checks the Firebase login token. When auth is not
// required (local testing), a stable anonymous user is used.
func (s *server) authenticate(w http.ResponseWriter, r *http.Request) (*authUser, bool) {
	token := strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	if token != "" {
		user, err := s.verifier.verify(token)
		if err == nil {
			return user, true
		}
		if s.cfg.RequireAuth {
			writeError(w, http.StatusUnauthorized,
				"Your login has expired. Please log in again and try.")
			return nil, false
		}
	}
	if s.cfg.RequireAuth {
		writeError(w, http.StatusUnauthorized,
			"Please log in first, then try again.")
		return nil, false
	}
	uid := r.Header.Get("X-CoreX-User")
	if uid == "" {
		uid = "anonymous"
	}
	return &authUser{UID: uid}, true
}

// allow is a gentle per-user rate limit so a leaked backend
// address cannot burn the whole Groq free quota in minutes.
func (s *server) allow(uid string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	kept := s.requests[uid][:0]
	for _, t := range s.requests[uid] {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= 120 {
		s.requests[uid] = kept
		return false
	}
	s.requests[uid] = append(kept, now)
	return true
}

func (s *server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		writeError(w, http.StatusNotFound, "Not found.")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>CoreX AI Backend</title></head>
<body style="font-family:sans-serif;background:#000;color:#fff;text-align:center;padding:48px 20px">
<h1>CoreX AI</h1><p>Backend is running.</p>
<p style="color:#aaa">Model: %s &middot; Memory: unlimited &middot; Tokens: no backend cap</p>
</body></html>`, s.cfg.GroqModel)
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":              true,
		"service":         "CoreX AI backend",
		"aiProvider":      "groq",
		"model":           s.cfg.GroqModel,
		"visionModel":     s.cfg.GroqVisionModel,
		"whisperModel":    s.cfg.GroqWhisperModel,
		"keyConfigured":   s.cfg.GroqAPIKey != "",
		"memory":          "unlimited (every message kept + running summary)",
		"tokenCap":        "none in backend (model limit applies)",
		"authRequired":    s.cfg.RequireAuth,
		"firebaseProject": s.cfg.FirebaseProjectID,
	})
}

type chatRequest struct {
	Message string        `json:"message"`
	Image   *imageInput   `json:"image"`
	History []ChatMessage `json:"history"`
	Stream  bool          `json:"stream"`
}

func (s *server) handleChat(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Use POST.")
		return
	}
	user, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	if !s.allow(user.UID) {
		writeError(w, http.StatusTooManyRequests,
			"Too many requests right now. Please try again in a little while.")
		return
	}
	var req chatRequest
	body, err := io.ReadAll(io.LimitReader(r.Body, 24<<20))
	if err != nil || json.Unmarshal(body, &req) != nil {
		writeError(w, http.StatusBadRequest, "The request could not be understood.")
		return
	}
	req.Message = strings.TrimSpace(req.Message)
	if req.Message == "" && (req.Image == nil || req.Image.Data == "") {
		writeError(w, http.StatusBadRequest, "An empty message cannot be sent.")
		return
	}
	if req.Message == "" {
		req.Message = "Describe this photo."
	}

	mem := s.memory.load(user.UID, user.Token)
	if user.Name != "" {
		if _, exists := mem.Preferences["name"]; !exists {
			mem.Preferences["name"] = user.Name
		}
	}
	// Learn directly stated preferences/facts before answering.
	prefs, facts := learnFromMessage(req.Message)
	for k, v := range prefs {
		mem.Preferences[k] = v
	}
	mem.addFacts(facts)

	history := buildContext(mem, req.History, req.Message, s.cfg.ContextTokenBudget)
	system := behaviourPrompt(mem.memoryBlock())

	finish := func(rawReply string) (string, modelPlan) {
		reply, plan := parseModelPlan(rawReply)
		if len(plan.Remember) > 0 {
			mem.addFacts(plan.Remember)
		}
		if plan.Mode == "chatbot" {
			plan.Mode = detectMode(req.Message)
		}
		// Voice preference: speak the reply when the user asked
		// for spoken answers (and the model did not already).
		if voice, _ := mem.Preferences["voiceReply"].(bool); voice {
			hasSpeak := false
			for _, a := range plan.Actions {
				if a.Type == "speak" {
					hasSpeak = true
				}
			}
			if !hasSpeak && reply != "" {
				plan.Actions = append(plan.Actions, Action{
					Type: "speak", Text: reply, Label: "Speak reply"})
			}
		}
		turn := []ChatMessage{
			{Role: "user", Text: req.Message},
			{Role: "assistant", Text: reply},
		}
		s.memory.saveTurn(mem, user.Token, turn)
		go s.maybeSummarize(mem, user.Token)
		return reply, plan
	}

	if req.Stream {
		s.streamChat(w, system, history, req.Image, finish)
		return
	}
	rawReply, err := s.groq.chat(system, history, req.Image)
	if err != nil {
		if ge, ok := err.(*groqError); ok {
			writeError(w, ge.Status, ge.Message)
			return
		}
		writeError(w, http.StatusBadGateway, "Something went wrong. Please try again.")
		return
	}
	reply, plan := finish(rawReply)
	writeJSON(w, http.StatusOK, map[string]any{
		"reply":    reply,
		"mode":     plan.Mode,
		"actions":  plan.Actions,
		"activity": "completed",
		"memory":   mem.Store,
	})
}

// streamChat sends SSE deltas: {"delta":"..."} then
// {"done":true,"reply":"...","mode":"...","actions":[...]}.
func (s *server) streamChat(w http.ResponseWriter, system string,
	history []ChatMessage, image *imageInput,
	finish func(string) (string, modelPlan)) {

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "Streaming is not available.")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	send := func(value any) {
		data, _ := json.Marshal(value)
		fmt.Fprintf(w, "data: %s\n\n", data)
		flusher.Flush()
	}
	rawReply, err := s.groq.chatStream(system, history, image, func(delta string) {
		send(map[string]any{"delta": delta})
	})
	if err != nil {
		message := "Something went wrong. Please try again."
		if ge, ok := err.(*groqError); ok {
			message = ge.Message
		}
		send(map[string]any{"error": message})
		return
	}
	reply, plan := finish(rawReply)
	send(map[string]any{"done": true, "reply": reply,
		"mode": plan.Mode, "actions": plan.Actions, "activity": "completed"})
}

// maybeSummarize compresses older conversation into the running
// long-term summary, in the background, after enough new messages.
func (s *server) maybeSummarize(mem *UserMemory, token string) {
	if s.cfg.SummaryEvery <= 0 || s.cfg.GroqAPIKey == "" {
		return
	}
	unsummarized := mem.MessageCount - mem.SummarizedCount
	if unsummarized < s.cfg.SummaryEvery || len(mem.Messages) == 0 {
		return
	}
	// Summarise everything except the most recent exchange.
	batch := mem.Messages
	if len(batch) > 2 {
		batch = batch[:len(batch)-2]
	}
	summary, err := s.groq.chat(
		"You maintain long-term memory notes. Reply with notes only.",
		[]ChatMessage{{Role: "user", Text: summaryPrompt(mem.Summary, batch)}}, nil)
	if err != nil || strings.TrimSpace(summary) == "" {
		return
	}
	mem.Summary = strings.TrimSpace(summary)
	mem.SummarizedCount = mem.MessageCount - 2
	if mem.SummarizedCount < 0 {
		mem.SummarizedCount = 0
	}
	s.memory.saveMeta(mem, token)
}

func (s *server) handleTranscribe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "Use POST.")
		return
	}
	user, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	if !s.allow(user.UID) {
		writeError(w, http.StatusTooManyRequests,
			"Too many requests right now. Please try again in a little while.")
		return
	}
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		writeError(w, http.StatusBadRequest, "The voice recording could not be read.")
		return
	}
	file, header, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "No voice recording was sent.")
		return
	}
	defer file.Close()
	audio, err := io.ReadAll(io.LimitReader(file, 32<<20))
	if err != nil || len(audio) == 0 {
		writeError(w, http.StatusBadRequest, "The voice recording was empty.")
		return
	}
	name := header.Filename
	if name == "" {
		name = "voice.m4a"
	}
	text, language, err := s.groq.transcribe(name, audio)
	if err != nil {
		if ge, ok := err.(*groqError); ok {
			writeError(w, ge.Status, ge.Message)
			return
		}
		writeError(w, http.StatusBadGateway, "Voice analysis failed. Please try again.")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"text": text, "language": language})
}

func (s *server) handleMemory(w http.ResponseWriter, r *http.Request) {
	user, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		mem := s.memory.load(user.UID, user.Token)
		writeJSON(w, http.StatusOK, map[string]any{
			"facts":        mem.Facts,
			"preferences":  mem.Preferences,
			"summary":      mem.Summary,
			"messageCount": mem.MessageCount,
			"store":        mem.Store,
		})
	case http.MethodPost:
		var req struct {
			Fact        string         `json:"fact"`
			Preferences map[string]any `json:"preferences"`
		}
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if json.Unmarshal(body, &req) != nil {
			writeError(w, http.StatusBadRequest, "The request could not be understood.")
			return
		}
		mem := s.memory.load(user.UID, user.Token)
		if strings.TrimSpace(req.Fact) != "" {
			mem.addFacts([]string{req.Fact})
		}
		for k, v := range req.Preferences {
			mem.Preferences[k] = v
		}
		s.memory.saveMeta(mem, user.Token)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "store": mem.Store})
	case http.MethodDelete:
		s.memory.clear(user.UID, user.Token)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeError(w, http.StatusMethodNotAllowed, "Use GET, POST or DELETE.")
	}
}

func (s *server) handleHistory(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "Use GET.")
		return
	}
	user, ok := s.authenticate(w, r)
	if !ok {
		return
	}
	mem := s.memory.load(user.UID, user.Token)
	writeJSON(w, http.StatusOK, map[string]any{
		"messages":     mem.Messages,
		"messageCount": mem.MessageCount,
		"store":        mem.Store,
	})
}
