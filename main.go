
package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"

	"corex-backend/config"
	"corex-backend/supabase"
)

type HealthResponse struct {
	Status  string `json:"status"`
	Name    string `json:"name"`
	Version string `json:"version"`
}

type ErrorResponse struct {
	Error string `json:"error"`
}

func writeJSON(w http.ResponseWriter, status int, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func healthHandler(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, HealthResponse{
		Status:  "online",
		Name:    "CoreX Backend",
		Version: "1.0.0",
	})
}

func googleLoginHandler(client *supabase.Client) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(
			r.Header.Get("Content-Type"),
			"application/json",
		) {
			writeJSON(w, http.StatusUnsupportedMediaType,
				ErrorResponse{Error: "Content-Type must be application/json"})
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		defer r.Body.Close()

		var request supabase.GoogleLoginRequest
		decoder := json.NewDecoder(r.Body)

		if err := decoder.Decode(&request); err != nil {
			writeJSON(w, http.StatusBadRequest,
				ErrorResponse{Error: "Invalid request body"})
			return
		}

		var extra interface{}
		if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
			writeJSON(w, http.StatusBadRequest,
				ErrorResponse{Error: "Only one JSON object is allowed"})
			return
		}

		if strings.TrimSpace(request.IDToken) == "" {
			writeJSON(w, http.StatusBadRequest,
				ErrorResponse{Error: "Google ID token is required"})
			return
		}

		session, err := client.SignInWithGoogle(
			request.IDToken,
			request.Nonce,
		)

		if err != nil {
			log.Println("Google authentication failed:", err)
			writeJSON(w, http.StatusUnauthorized,
				ErrorResponse{Error: "Google authentication failed"})
			return
		}

		writeJSON(w, http.StatusOK, session)
	}
}

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatal("Configuration error:", err)
	}

	client, err := supabase.NewClient(
		cfg.SupabaseURL,
		cfg.SupabaseKey,
	)
	if err != nil {
		log.Fatal("Supabase client error:", err)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", healthHandler)
	mux.HandleFunc("POST /auth/google", googleLoginHandler(client))

	server := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * 1e9,
		ReadTimeout:       15 * 1e9,
		WriteTimeout:      30 * 1e9,
		IdleTimeout:       60 * 1e9,
	}

	log.Println("CoreX Backend starting on port", cfg.Port)

	if err := server.ListenAndServe(); err != nil &&
		err != http.ErrServerClosed {
		log.Fatal("Server error:", err)
	}
}
