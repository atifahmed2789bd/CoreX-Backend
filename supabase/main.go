
package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"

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
	json.NewEncoder(w).Encode(data)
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

		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, ErrorResponse{
				Error: "Method not allowed",
			})
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		defer r.Body.Close()

		var loginRequest supabase.GoogleLoginRequest

		if err := json.NewDecoder(r.Body).Decode(&loginRequest); err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "Invalid request body",
			})
			return
		}

		session, err := client.SignInWithGoogle(
			loginRequest.IDToken,
			loginRequest.Nonce,
		)

		if err != nil {
			log.Println("Google authentication failed:", err)

			writeJSON(w, http.StatusUnauthorized, ErrorResponse{
				Error: "Google authentication failed",
			})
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

	supabaseClient, err := supabase.NewClient(
		cfg.SupabaseURL,
		cfg.SupabaseKey,
	)
	if err != nil {
		log.Fatal("Supabase client error:", err)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", healthHandler)
	mux.HandleFunc(
		"POST /auth/google",
		googleLoginHandler(supabaseClient),
	)

	port := os.Getenv("PORT")
	if port == "" {
		port = cfg.Port
	}

	server := &http.Server{
		Addr:    ":" + port,
		Handler: mux,
	}

	log.Println("CoreX Backend starting on port", port)

	if err := server.ListenAndServe(); err != nil {
		log.Fatal("Server error:", err)
	}
}
