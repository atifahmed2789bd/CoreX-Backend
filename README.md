# CoreX Backend

Central backend service for CoreX AI.

## Technology
- Go 1.23
- Supabase Authentication
- Google Sign-In

## API Endpoints

### Health Check
GET /health

### Google Login
POST /auth/google

Request body:

{
  "id_token": "GOOGLE_ID_TOKEN",
  "nonce": "OPTIONAL_NONCE"
}

## Configuration

Copy `.env.example` to `.env` and configure:

- PORT
- SUPABASE_URL
- SUPABASE_ANON_KEY
