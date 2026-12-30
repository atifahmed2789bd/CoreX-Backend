# CoreX AI Backend (AI folder)

সম্পূর্ণ AI backend এই একটা **AI** ফোল্ডারের ভিতরেই আছে।
**Cloudflare (dash.cloudflare.com) দিয়ে deploy করার জন্য `worker.js` +
`wrangler.toml` আছে** — এটাই প্রধান পথ। একই backend Go ভাষাতেও আছে
(`ai_ans.go` সহ), নিজের সার্ভার/Render-এ চালাতে চাইলে।

## ফাইলগুলো

| ফাইল | কাজ |
|---|---|
| `ai_ans.go` | **AI-এর আচরণ** — ব্যক্তিত্ব, ভাষা, chatbot/assistant/agent মোড, permission নিয়ম, memory নিয়ম, ফোনে কাজ করার action। আচরণ বদলাতে এই ফাইলের লেখা বদলালেই হবে |
| `worker.js` | **Cloudflare Worker** — সব route (`/api/chat`, `/api/transcribe`, `/api/memory`, `/api/history`, `/api/health`), KV memory |
| `wrangler.toml` | Cloudflare সেটিংস (Worker নাম `corex-backend`, KV binding) |
| `main.go` | Go সার্ভার আর সব route |
| `memory.go` | **Unlimited memory** — সব মেসেজ চিরদিন রাখা হয়, পুরোনো কথা summary হয়ে প্রতিটা উত্তরে সাথে যায় |
| `store_firestore.go` | Memory তোমার Google অ্যাকাউন্টে (Firestore) সেভ হয় |
| `groq.go` | Groq chat + Whisper ভয়েস বিশ্লেষণ। Backend থেকে কোনো token cap নেই |
| `auth.go` | App-এর Firebase login token যাচাই — শুধু তুমিই backend ব্যবহার করতে পারবে |
| `config.go` | Environment সেটিংস |

## Memory আর token নিয়ে সত্যি কথা

- **Memory unlimited:** backend কোনো মেসেজ মুছে না। সব মেসেজ, fact আর
  পছন্দ সেভ থাকে, পুরোনো অংশ summary হয়ে AI-এর কাছে যায়, তাই AI
  সবকিছু মনে রাখতে পারে।
- **Token unlimited (backend থেকে):** backend কোনো `max_tokens` cap
  বসায় না, context budget-ও অনেক বড় (১,০০,০০০)। কিন্তু Groq-এর free
  tier-এর নিজের সীমা আর মডেলের context window-এর সীমা থাকবেই —
  সেটা কোনো backend দিয়েই সরানো যায় না। সীমা শেষ হলে app-এ English
  error দেখাবে, কিছুক্ষণ পরে আবার চলবে।

## Deploy (Cloudflare — dash.cloudflare.com)

1. [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages**
   → **Create** → **Connect to Git** (বা Import a repository)।
2. GitHub connect করে **`CoreX-Backend`** repository select করো।
   Cloudflare-এর GitHub app-কে এই repository-তে access দাও।
3. সেটিংস ঠিক এইভাবে দাও:
   - **Project/Worker name:** `corex-backend`
   - **Production branch:** `main`
   - **Root directory:** `AI`
   - **Build command:** খালি রাখো
   - **Deploy command:** `npx wrangler deploy`
4. **Save and Deploy** চাপ দাও। প্রথম deploy-এ memory-র KV
   namespace নিজে নিজে তৈরি হয়ে যাবে, আলাদা কিছু করতে হবে না।
5. Deploy হয়ে গেলে Worker-টা খোলো → **Settings → Variables and
   Secrets** → **Add** → নাম `GROQ_API_KEY`, মান তোমার Groq API key,
   **Secret** হিসেবে সেভ করো। তারপর আবার **Deploy** দাও
   (বা Deployments থেকে Retry)।
6. ঠিকানা হবে এমন: `https://corex-backend.atifahmed2789.workers.dev`
   ব্রাউজারে খুললে "Backend is running on Cloudflare" দেখাবে,
   `/api/health` খুললে `keyConfigured: true` দেখা উচিত।

এরপর থেকে GitHub-এ push দিলেই Cloudflare নিজে নিজে নতুন version
deploy করে দেবে।

> Render-এ চালাতে চাইলে Go version-টা আছে: Root Directory `AI`,
> Build `go build -o corex-ai .`, Start `./corex-ai`, Environment-এ
> `GROQ_API_KEY`।

## App-এর সাথে যোগ করা

App-এর `app/chat-receiver.josn`-এ:

```json
{
  "api": { "key": "", "model": "openai/gpt-oss-120b" },
  "backend": { "url": "https://corex-backend.atifahmed2789.workers.dev" }
}
```

`api.key` খালি রাখো — key শুধু সার্ভারে থাকবে, app থেকে কেউ বের
করতে পারবে না। তারপর app আবার build করো। Chat, memory আর ভয়েস
বিশ্লেষণ — সব backend দিয়ে চলবে।

## Firestore memory (শুধু Go version-এর জন্য)

Cloudflare version-এ memory KV-তে সেভ হয়, Firestore লাগে না।
Go version চালালে memory Google অ্যাকাউন্টে সেভ হতে Firestore rules-এ নিজের ডাটায়
অনুমতি লাগবে। Firebase console → Firestore Database → Rules-এ
এইটুকু থাকলেই হবে (আগের rules-এর ভিতরে মিলিয়ে বসাও):

```
match /users/{uid}/{document=**} {
  allow read, write: if request.auth != null && request.auth.uid == uid;
}
```

Rules না থাকলেও backend চলবে — তখন memory সার্ভারের ফাইলে সেভ হবে
(Render free-তে redeploy/restart হলে সেই ফাইল মুছে যেতে পারে, তাই
Firestore rules-টাই আসল সমাধান)।

## নিজের কম্পিউটারে চালানো

```bash
cd AI
GROQ_API_KEY=তোমার-key REQUIRE_AUTH=false go run .
# http://localhost:8080/api/health
go test ./...
```

## Environment সেটিংস

| নাম | Default | কাজ |
|---|---|---|
| `GROQ_API_KEY` | — | Groq API key (অবশ্যই লাগবে) |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Chat মডেল |
| `GROQ_VISION_MODEL` | chat মডেলটাই | ছবির জন্য মডেল |
| `GROQ_WHISPER_MODEL` | `whisper-large-v3-turbo` | ভয়েস বিশ্লেষণ মডেল |
| `FIREBASE_PROJECT_ID` | `aaa-corexai` | Login যাচাই + Firestore |
| `REQUIRE_AUTH` | `true` | Login ছাড়া কেউ ব্যবহার করতে পারবে না |
| `CONTEXT_TOKEN_BUDGET` | `100000` | একবারে কতটা পুরোনো কথা AI দেখবে |
| `MAX_TOKENS` | `0` (cap নেই) | উত্তরের সর্বোচ্চ দৈর্ঘ্য |
| `MEMORY_SUMMARY_EVERY` | `40` | কত মেসেজ পরপর পুরোনো memory summary হবে |
| `DATA_DIR` | `./data` | Local memory ফাইলের জায়গা |
| `PORT` | `8080` | সার্ভার port (Render নিজে দেয়) |
