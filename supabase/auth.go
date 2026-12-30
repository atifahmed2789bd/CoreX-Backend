
package supabase

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

type AuthUser struct {
	ID    string `json:"id"`
	Email string `json:"email"`
}

type AuthSession struct {
	AccessToken  string   `json:"access_token"`
	RefreshToken string   `json:"refresh_token"`
	TokenType    string   `json:"token_type"`
	ExpiresIn    int      `json:"expires_in"`
	User         AuthUser `json:"user"`
}

func (c *Client) SignInWithGoogle(
	googleIDToken string,
	nonce string,
) (*AuthSession, error) {

	if googleIDToken == "" {
		return nil, errors.New("Google ID token is required")
	}

	payload := map[string]string{
		"provider": "google",
		"id_token": googleIDToken,
	}

	if nonce != "" {
		payload["nonce"] = nonce
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	endpoint := c.URL + "/auth/v1/token?grant_type=id_token"

	req, err := http.NewRequest(
		http.MethodPost,
		endpoint,
		bytes.NewReader(body),
	)
	if err != nil {
		return nil, err
	}

	req.Header.Set("apikey", c.APIKey)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf(
			"Google login failed: Supabase HTTP %d",
			resp.StatusCode,
		)
	}

	var session AuthSession

	if err := json.NewDecoder(resp.Body).Decode(&session); err != nil {
		return nil, err
	}

	if session.AccessToken == "" || session.User.ID == "" {
		return nil, errors.New("invalid Supabase session")
	}

	return &session, nil
}
