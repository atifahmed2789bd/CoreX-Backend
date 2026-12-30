
package supabase

import (
	"errors"
	"net/http"
	"strings"
	"time"
)

type Client struct {
	URL        string
	APIKey     string
	HTTPClient *http.Client
}

func NewClient(url, apiKey string) (*Client, error) {
	url = strings.TrimRight(url, "/")

	if url == "" || apiKey == "" {
		return nil, errors.New("supabase configuration is missing")
	}

	return &Client{
		URL:    url,
		APIKey: apiKey,
		HTTPClient: &http.Client{
			Timeout: 15 * time.Second,
		},
	}, nil
}
