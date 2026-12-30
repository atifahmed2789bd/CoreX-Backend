package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"time"
)

// ============================================================
// groq.go — the only AI provider (as the user chose): Groq.
// Chat completions (normal + streaming) and Whisper voice
// transcription. The API key comes from the server environment.
// No token cap is set by the backend unless MAX_TOKENS is set —
// replies can be as long as the model itself allows.
// ============================================================

type groqClient struct {
	cfg    Config
	client *http.Client
	// baseURL is overridable in tests.
	baseURL string
}

func newGroqClient(cfg Config) *groqClient {
	return &groqClient{cfg: cfg,
		client:  &http.Client{Timeout: 120 * time.Second},
		baseURL: "https://api.groq.com/openai/v1"}
}

type imageInput struct {
	Data     string `json:"data"`
	MimeType string `json:"mimeType"`
}

// chatMessage builds one Groq message; the last user message may
// carry a photo.
func groqMessages(system string, history []ChatMessage, image *imageInput) []any {
	messages := []any{map[string]any{"role": "system", "content": system}}
	for i, m := range history {
		if image != nil && image.Data != "" && i == len(history)-1 && m.Role == "user" {
			mime := image.MimeType
			if mime == "" {
				mime = "image/jpeg"
			}
			messages = append(messages, map[string]any{
				"role": "user",
				"content": []any{
					map[string]any{"type": "text", "text": m.Text},
					map[string]any{"type": "image_url", "image_url": map[string]any{
						"url": "data:" + mime + ";base64," + image.Data}},
				},
			})
			continue
		}
		messages = append(messages, map[string]any{"role": m.Role, "content": m.Text})
	}
	return messages
}

func (g *groqClient) modelFor(image *imageInput) string {
	if image != nil && image.Data != "" {
		return g.cfg.GroqVisionModel
	}
	return g.cfg.GroqModel
}

type groqError struct {
	Status  int
	Message string
}

func (e *groqError) Error() string { return e.Message }

// friendlyError turns a Groq failure into a clear English message.
func friendlyGroqError(status int, body []byte) error {
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(body, &parsed)
	switch {
	case status == 401 || status == 403:
		return &groqError{status, "The Groq API key on the server is wrong or expired. Check GROQ_API_KEY in the hosting settings."}
	case status == 429:
		return &groqError{status, "The Groq free limit is reached, or too many requests are going right now. Please try again in a little while."}
	case status == 413:
		return &groqError{status, "That message or photo is too large for the model. Please send a smaller one."}
	case parsed.Error.Message != "":
		return &groqError{status, "Groq error: " + parsed.Error.Message}
	default:
		return &groqError{status, fmt.Sprintf("Groq server error (%d). Please try again.", status)}
	}
}

func (g *groqClient) chat(system string, history []ChatMessage, image *imageInput) (string, error) {
	if g.cfg.GroqAPIKey == "" {
		return "", &groqError{500, "AI is not connected yet. Add GROQ_API_KEY in the hosting settings and redeploy."}
	}
	payload := map[string]any{
		"model":       g.modelFor(image),
		"messages":    groqMessages(system, history, image),
		"temperature": g.cfg.Temperature,
		"stream":      false,
	}
	if g.cfg.MaxTokens > 0 {
		payload["max_tokens"] = g.cfg.MaxTokens
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequest("POST", g.baseURL+"/chat/completions", bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+g.cfg.GroqAPIKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := g.client.Do(req)
	if err != nil {
		return "", &groqError{502, "Could not reach Groq. Check the server internet connection and try again."}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return "", friendlyGroqError(resp.StatusCode, body)
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || len(parsed.Choices) == 0 {
		return "", &groqError{502, "The Groq reply could not be understood. Please try again."}
	}
	return parsed.Choices[0].Message.Content, nil
}

// chatStream streams reply deltas to onDelta and returns the full text.
func (g *groqClient) chatStream(system string, history []ChatMessage,
	image *imageInput, onDelta func(string)) (string, error) {
	if g.cfg.GroqAPIKey == "" {
		return "", &groqError{500, "AI is not connected yet. Add GROQ_API_KEY in the hosting settings and redeploy."}
	}
	payload := map[string]any{
		"model":       g.modelFor(image),
		"messages":    groqMessages(system, history, image),
		"temperature": g.cfg.Temperature,
		"stream":      true,
	}
	if g.cfg.MaxTokens > 0 {
		payload["max_tokens"] = g.cfg.MaxTokens
	}
	data, _ := json.Marshal(payload)
	req, err := http.NewRequest("POST", g.baseURL+"/chat/completions", bytes.NewReader(data))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+g.cfg.GroqAPIKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := g.client.Do(req)
	if err != nil {
		return "", &groqError{502, "Could not reach Groq. Check the server internet connection and try again."}
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		body, _ := io.ReadAll(resp.Body)
		return "", friendlyGroqError(resp.StatusCode, body)
	}
	var full strings.Builder
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		chunk := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if chunk == "[DONE]" {
			break
		}
		var parsed struct {
			Choices []struct {
				Delta struct {
					Content string `json:"content"`
				} `json:"delta"`
			} `json:"choices"`
		}
		if json.Unmarshal([]byte(chunk), &parsed) == nil && len(parsed.Choices) > 0 {
			delta := parsed.Choices[0].Delta.Content
			if delta != "" {
				full.WriteString(delta)
				if onDelta != nil {
					onDelta(delta)
				}
			}
		}
	}
	return full.String(), scanner.Err()
}

// transcribe sends a voice recording to Groq Whisper. Language is
// auto-detected, so Bengali speech becomes Bengali text, English
// becomes English, and so on.
func (g *groqClient) transcribe(fileName string, audio []byte) (string, string, error) {
	if g.cfg.GroqAPIKey == "" {
		return "", "", &groqError{500, "Voice analysis is not connected yet. Add GROQ_API_KEY in the hosting settings and redeploy."}
	}
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	part, err := writer.CreateFormFile("file", fileName)
	if err != nil {
		return "", "", err
	}
	if _, err := part.Write(audio); err != nil {
		return "", "", err
	}
	_ = writer.WriteField("model", g.cfg.GroqWhisperModel)
	_ = writer.WriteField("response_format", "verbose_json")
	_ = writer.WriteField("temperature", "0")
	if err := writer.Close(); err != nil {
		return "", "", err
	}
	req, err := http.NewRequest("POST", g.baseURL+"/audio/transcriptions", &buf)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+g.cfg.GroqAPIKey)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := g.client.Do(req)
	if err != nil {
		return "", "", &groqError{502, "Could not reach Groq for voice analysis. Please try again."}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		return "", "", friendlyGroqError(resp.StatusCode, body)
	}
	var parsed struct {
		Text     string `json:"text"`
		Language string `json:"language"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", "", &groqError{502, "The voice analysis reply could not be understood. Please try again."}
	}
	return strings.TrimSpace(parsed.Text), parsed.Language, nil
}
