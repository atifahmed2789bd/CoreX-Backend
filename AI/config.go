package main

import (
	"os"
	"strconv"
	"strings"
)

// Config is everything the backend needs from the environment.
// Secrets (the Groq API key) only ever live here, on the server —
// never in the app, never in GitHub.
type Config struct {
	Port               string
	GroqAPIKey         string
	GroqModel          string
	GroqVisionModel    string
	GroqWhisperModel   string
	FirebaseProjectID  string
	RequireAuth        bool
	DataDir            string
	ContextTokenBudget int // 0 = as large as the model allows
	MaxTokens          int // 0 = no backend cap (model cap applies)
	Temperature        float64
	SummaryEvery       int // summarise old memory after this many new messages
}

func loadConfig() Config {
	cfg := Config{
		Port:               envOr("PORT", "8080"),
		GroqAPIKey:         strings.TrimSpace(os.Getenv("GROQ_API_KEY")),
		GroqModel:          envOr("GROQ_MODEL", "openai/gpt-oss-120b"),
		GroqVisionModel:    strings.TrimSpace(os.Getenv("GROQ_VISION_MODEL")),
		GroqWhisperModel:   envOr("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo"),
		FirebaseProjectID:  envOr("FIREBASE_PROJECT_ID", "aaa-corexai"),
		RequireAuth:        envBool("REQUIRE_AUTH", true),
		DataDir:            envOr("DATA_DIR", "./data"),
		ContextTokenBudget: min(envInt("CONTEXT_TOKEN_BUDGET", 100000), 4500), // Groq free tier: 8,000 tokens/minute
		MaxTokens:          envInt("MAX_TOKENS", 0),
		Temperature:        envFloat("TEMPERATURE", 0.7),
		SummaryEvery:       envInt("MEMORY_SUMMARY_EVERY", 40),
	}
	if cfg.MaxTokens <= 0 {
		cfg.MaxTokens = 2500 // fits Groq free tier 8,000 tokens/minute
	}
	if cfg.GroqVisionModel == "" {
		cfg.GroqVisionModel = cfg.GroqModel
	}
	return cfg
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch v {
	case "true", "1", "yes", "on":
		return true
	case "false", "0", "no", "off":
		return false
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv(key))); err == nil {
		return v
	}
	return fallback
}

func envFloat(key string, fallback float64) float64 {
	if v, err := strconv.ParseFloat(strings.TrimSpace(os.Getenv(key)), 64); err == nil {
		return v
	}
	return fallback
}
