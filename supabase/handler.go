
package supabase

type GoogleLoginRequest struct {
	IDToken string `json:"id_token"`
	Nonce   string `json:"nonce,omitempty"`
}
