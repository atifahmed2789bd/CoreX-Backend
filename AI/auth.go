package main

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ============================================================
// auth.go — verifies the Firebase login token the app sends
// (Authorization: Bearer <token>), so memory is tied to the
// user's own Google account and nobody else can use the backend.
// Standard library only: RS256 signature check against Google's
// published certificates.
// ============================================================

type authUser struct {
	UID   string
	Email string
	Name  string
	Token string
}

type firebaseVerifier struct {
	projectID string
	client    *http.Client
	mu        sync.Mutex
	certs     map[string]*rsa.PublicKey
	certsExp  time.Time
}

func newFirebaseVerifier(projectID string) *firebaseVerifier {
	return &firebaseVerifier{
		projectID: projectID,
		client:    &http.Client{Timeout: 10 * time.Second},
		certs:     map[string]*rsa.PublicKey{},
	}
}

func (v *firebaseVerifier) verify(idToken string) (*authUser, error) {
	parts := strings.Split(idToken, ".")
	if len(parts) != 3 {
		return nil, errors.New("bad token")
	}
	headerJSON, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, errors.New("bad token header")
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(headerJSON, &header); err != nil || header.Alg != "RS256" {
		return nil, errors.New("bad token header")
	}
	claimsJSON, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, errors.New("bad token claims")
	}
	var claims struct {
		Aud   string `json:"aud"`
		Iss   string `json:"iss"`
		Sub   string `json:"sub"`
		Exp   int64  `json:"exp"`
		Email string `json:"email"`
		Name  string `json:"name"`
	}
	if err := json.Unmarshal(claimsJSON, &claims); err != nil {
		return nil, errors.New("bad token claims")
	}
	if claims.Aud != v.projectID ||
		claims.Iss != "https://securetoken.google.com/"+v.projectID ||
		claims.Sub == "" || time.Now().Unix() > claims.Exp {
		return nil, errors.New("token not valid for this app")
	}
	key, err := v.publicKey(header.Kid)
	if err != nil {
		return nil, err
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, errors.New("bad token signature")
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], sig); err != nil {
		return nil, errors.New("token signature check failed")
	}
	return &authUser{UID: claims.Sub, Email: claims.Email,
		Name: claims.Name, Token: idToken}, nil
}

func (v *firebaseVerifier) publicKey(kid string) (*rsa.PublicKey, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if key, ok := v.certs[kid]; ok && time.Now().Before(v.certsExp) {
		return key, nil
	}
	resp, err := v.client.Get(
		"https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com")
	if err != nil {
		return nil, fmt.Errorf("cannot fetch login certificates: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	var pemCerts map[string]string
	if err := json.Unmarshal(body, &pemCerts); err != nil {
		return nil, errors.New("bad login certificates")
	}
	v.certs = map[string]*rsa.PublicKey{}
	for id, pemText := range pemCerts {
		block, _ := pem.Decode([]byte(pemText))
		if block == nil {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			continue
		}
		if pub, ok := cert.PublicKey.(*rsa.PublicKey); ok {
			v.certs[id] = pub
		}
	}
	v.certsExp = time.Now().Add(time.Hour)
	key, ok := v.certs[kid]
	if !ok {
		return nil, errors.New("unknown login certificate")
	}
	return key, nil
}
