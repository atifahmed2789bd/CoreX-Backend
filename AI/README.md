# CoreX AI Backend (AI folder)

সম্পূর্ণ AI backend এই একটা **AI** ফোল্ডারের ভিতরেই আছে। Go ভাষায় লেখা,
কোনো বাইরের library লাগে না।

## ফাইলগুলো

| ফাইল | কাজ |
|---|---|
| `ai_ans.go` | **AI-এর আচরণ** — ব্যক্তিত্ব, ভাষা, chatbot/assistant/agent মোড, permission নিয়ম, memory নিয়ম, ফোনে কাজ করার action। আচরণ বদলাতে এই ফাইলের লেখা বদলালেই হবে |
| `main.go` | সার্ভার আর সব route (`/api/chat`, `/api/transcribe`, `/api/memory`, `/api/history`, `/api/health`) |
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

## Deploy (Render free)

Go backend Cloudflare Workers-এ চলে না, তাই এটা **Render**-এর free
web service-এ চলবে।

1. [render.com](https://render.com) → **New → Web Service** → এই
   GitHub repository (`CorexAI`) select করো।
2. সেটিংস:
   - **Root Directory:** `AI`
   - **Runtime:** Go
   - **Build Command:** `go build -o corex-ai .`
   - **Start Command:** `./corex-ai`
   - **Instance Type:** Free
3. **Environment**-এ যোগ করো:
   - `GROQ_API_KEY` = তোমার Groq API key (শুধু এখানেই, GitHub-এ নয়)
   - চাইলে `GROQ_MODEL` (default `openai/gpt-oss-120b`),
     `GROQ_VISION_MODEL` (ছবি দেখতে পারে এমন মডেল)
4. **Deploy** দাও। হয়ে গেলে ঠিকানা পাবে, যেমন
   `https://corexai.onrender.com` — ব্রাউজারে খুললে "Backend is
   running" দেখাবে। `/api/health` খুললে সব সেটিংস দেখা যাবে।

> Render free service কিছুক্ষণ ব্যবহার না হলে ঘুমিয়ে যায়, প্রথম
> উত্তরটা আসতে একটু সময় লাগতে পারে। এটা free tier-এর নিয়ম।

## App-এর সাথে যোগ করা

App-এর `app/chat-receiver.josn`-এ:

```json
{
  "api": { "key": "", "model": "openai/gpt-oss-120b" },
  "backend": { "url": "https://corexai.onrender.com" }
}
```

`api.key` খালি রাখো — key শুধু সার্ভারে থাকবে, app থেকে কেউ বের
করতে পারবে না। তারপর app আবার build করো। Chat, memory আর ভয়েস
বিশ্লেষণ — সব backend দিয়ে চলবে।

## Firestore memory চালু করা (একবার)

Memory Google অ্যাকাউন্টে সেভ হতে Firestore rules-এ নিজের ডাটায়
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
