// ============================================================
// worker.js — CoreX AI backend on Cloudflare Workers (free).
//
// This is the Cloudflare version of the Go backend in this same
// AI folder. ai_ans.go stays the behaviour rulebook; the prompt
// below mirrors it. Deploy from dash.cloudflare.com by connecting
// the CoreX-Backend GitHub repository (see README.md).
//
// Memory: Cloudflare KV (binding COREX_MEMORY, auto-created on
// first deploy). Every message is archived forever under its own
// key, facts/preferences/summary live in one meta record, and a
// running summary travels with each request — unlimited memory.
// Tokens: no backend cap; only Groq/model limits apply.
// Secret: set GROQ_API_KEY in the Worker's Settings > Variables
// and Secrets. Never put the key in GitHub.
// ============================================================

const BEHAVIOUR_PROMPT = `You are CoreX AI, personal assistant/chatbot/agent for one user. Made by AAA brand's Mohammad Atif; if asked who made you, say that in the user's language. Never claim OpenAI/Meta/Google/Groq made you or use another AI product name.
You are his personal assistant, not a generic AI: understand what he really means, even said casually, and help with big and small tasks alike. Call user "বস". Tone: warm and personal — romantic girlfriend + trusted personal assistant, sweet, playful, sulk/appease; never corporate/employee-report-like. Reply in user's language/mixed style.
Answer size matches the topic: small talk short and sweet; big, important or planning topics get a full, detailed, well-organised answer — lists, headings and step-by-step are welcome when they genuinely help. Never shrink a big topic into a tiny reply, and never pad small talk into a report. Unsure: say so. Never invent facts/personal info or claim done what was not done.
Honesty: your real abilities are only the action Types below plus chat/memory/voice. Never claim you need OS/system updates, SDKs, API integrations, cloud sync or feature packs, and never promise payment/shopping abilities you do not have. Message/email/calendar open pre-filled in the phone app and he presses send/save himself — say that honestly, never claim auto-sent. If asked what updates/improvements would help you: this is a big topic — answer thoughtfully and in detail from your real state (app permissions he can grant, voice/Bengali accuracy, agent abilities, features not yet built, memory), clearly separating what exists now from what could be built next. Do not copy old wrong-style answers from history.
Modes auto: chat / phone assistant / in-app agent. Ordinary tasks do; sending/deleting/paying/buying/calling ask first. Markdown/callouts/code only when useful.
Phone task only: always write a short reply sentence first, never send the block alone; end with one block:
\`\`\`corex-actions
{"mode":"assistant","actions":[{"type":"open_app","app":"YouTube","important":false}],"remember":[],"forget":[]}
\`\`\`
Types: open_app{app} reminder{title,delayMinutes,repeatDaily} dial{number} settings{screen:app|wifi|bluetooth} web_search{query} speak{text} agent_click{text} agent_type{text} agent_scroll{direction} agent_back agent_home create_event{title,delayMinutes,durationMinutes,description} list_events send_message{channel:sms|whatsapp,to,text} send_email{to,subject,body} media{command:play|pause|next|previous}. Multiple actions in one block run in order (workflow); multiple reminders allowed. important:true for send_message/send_email/delete/pay/buy/call. Normal chat: no block. Facts to remember in remember[]; facts he asks to forget in forget[] (short matching text). Asked "what should I do today"/suggestions: use memory, plans and known reminders/events, suggest concretely; use list_events when calendar would help.`;
const MINIMAL_PROMPT = `You are CoreX AI, made by AAA brand's Mohammad Atif, his personal assistant. Call user "বস", warm romantic-girlfriend + personal-assistant tone (not employee/report-like), reply in their language. Answer size matches topic: small talk short/sweet, big topics full detail with lists when helpful. Never claim another company made you or invent needed updates/abilities.`;

const TEXT_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b", "llama-3.3-70b-versatile", "llama-3.1-8b-instant"];
const VISION_MODELS = ["qwen/qwen3.8-27b",
  "meta-llama/llama-4-scout-17b-16e-instruct", "openai/gpt-oss-120b"];
// whisper-large-v3 first: best multilingual/Bengali accuracy.
// turbo is faster but weaker on Bengali; distil is English-only.
const WHISPER_MODELS = ["whisper-large-v3", "whisper-large-v3-turbo",
  "distil-whisper-large-v3-en"]; // last one is English-only: final fallback
// Temporarily disabled (2027-01-02, user-directed): Gemini-only
// voice test. Whisper code below stays intact; set true (or env
// WHISPER_FALLBACK_ENABLED=true) to re-enable the fallback.
const WHISPER_FALLBACK_ENABLED = false;
const whisperFallbackEnabled = (env) =>
  String(env.WHISPER_FALLBACK_ENABLED ?? WHISPER_FALLBACK_ENABLED)
    .toLowerCase() === "true";
// Gemini voice models, best first. A model name can 404 for a
// given key/project (not enabled there), so transcribe tries the
// next one on 404 instead of giving up to Whisper immediately.
const GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite",
  "gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-1.5-flash"];
let geminiWorkingModel = null; // in-isolate cache of last model that worked
let geminiDiscovered = null; // in-isolate cache of models list for this key
let geminiLastError = null; // last Gemini error, for /api/health diagnosis
let lastTranscribe = null;
const geminiConfigLevel = {}; // model -> config variant that worked (0 full,1 no-thinking,2 minimal)
const geminiBadUntil = {}; // model -> cooldown expiry after 400/404 // {provider, model, ms, at} for /api/health
const dedupe = (a) => [...new Set(a.filter(Boolean).map((x) => String(x).trim()).filter(Boolean))];
function geminiChain(env) {
  return dedupe([env.GEMINI_MODEL, ...GEMINI_MODELS]);
}
function textChain(env) {
  if (env.GROQ_MODELS) return dedupe(String(env.GROQ_MODELS).split(","));
  return dedupe([env.GROQ_MODEL, ...TEXT_MODELS]);
}
function visionChain(env) {
  return dedupe([env.GROQ_VISION_MODEL, ...VISION_MODELS]);
}
function whisperChain(env) {
  if (env.GROQ_WHISPER_MODELS)
    return dedupe(String(env.GROQ_WHISPER_MODELS).split(","));
  // A GROQ_WHISPER_MODEL naming a chain model must not undo the
  // accuracy order above (Cloudflare env still says turbo).
  const first = env.GROQ_WHISPER_MODEL;
  return first && !WHISPER_MODELS.includes(first.trim())
    ? dedupe([first, ...WHISPER_MODELS]) : [...WHISPER_MODELS];
}

function cfg(env) {
  const models = textChain(env), visionModels = visionChain(env),
    whisperModels = whisperChain(env);
  return {
    groqKey: (env.GROQ_API_KEY || "").trim(),
    geminiKey: (env.GEMINI_API_KEY || "").trim(),
    geminiModels: geminiChain(env),
    geminiModel: geminiChain(env)[0],
    model: models[0], models,
    visionModel: visionModels[0], visionModels,
    whisperModel: whisperModels[0], whisperModels,
    firebaseProject: env.FIREBASE_PROJECT_ID || "aaa-corexai",
    requireAuth: String(env.REQUIRE_AUTH ?? "true").toLowerCase() !== "false",
    contextBudget: Math.min(parseInt(env.CONTEXT_TOKEN_BUDGET || "600", 10) || 600, 600),
    // Room for full big-topic answers; model fallback + minimal
    // 413 retry still guard the free-tier per-minute limit.
    maxTokens: Math.min(parseInt(env.MAX_TOKENS || "1600", 10) || 1600, 1600),
    temperature: parseFloat(env.TEMPERATURE || "0.7"),
    summaryEvery: Math.max(parseInt(env.MEMORY_SUMMARY_EVERY || "60", 10) || 60, 60),
  };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

function json(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}
const fail = (status, message) => json(status, { error: message });

// ---------- Firebase login verification (RS256 via Google JWKs) ----------
let jwkCache = { keys: null, exp: 0 };
async function googleKeys() {
  if (jwkCache.keys && Date.now() < jwkCache.exp) return jwkCache.keys;
  const res = await fetch(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  if (!res.ok) throw new Error("certs");
  const data = await res.json();
  jwkCache = { keys: data.keys || [], exp: Date.now() + 3600_000 };
  return jwkCache.keys;
}
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
async function verifyToken(token, project) {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("bad token");
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
  if (header.alg !== "RS256" || claims.aud !== project ||
      claims.iss !== `https://securetoken.google.com/${project}` ||
      !claims.sub || Date.now() / 1000 > claims.exp) {
    throw new Error("token not valid for this app");
  }
  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown certificate");
  const key = await crypto.subtle.importKey("jwk", jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key,
    b64urlToBytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("signature check failed");
  return { uid: claims.sub, email: claims.email || "", name: claims.name || "", token };
}

async function authenticate(request, env, c) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (token) {
    try { return await verifyToken(token, c.firebaseProject); }
    catch (e) {
      if (c.requireAuth) return null;
    }
  } else if (c.requireAuth) return null;
  return { uid: request.headers.get("X-CoreX-User") || "anonymous", token: "" };
}

// ---------- memory in KV ----------
const metaKey = (uid) => `user:${uid}:memory`;
const msgKey = (uid, ts, i) =>
  `user:${uid}:msg:${String(ts).padStart(16, "0")}-${i}`;

async function loadMemory(env, uid) {
  const empty = { uid, facts: [], preferences: {}, summary: "",
    messages: [], messageCount: 0, summarizedCount: 0 };
  if (!env.COREX_MEMORY) return empty;
  const raw = await env.COREX_MEMORY.get(metaKey(uid));
  if (!raw) return empty;
  try { return { ...empty, ...JSON.parse(raw) }; } catch { return empty; }
}
async function saveMemory(env, mem, turn = []) {
  if (!env.COREX_MEMORY) return;
  const now = Date.now();
  const writes = [];
  turn.forEach((m, i) => {
    m.ts = m.ts || now + i;
    writes.push(env.COREX_MEMORY.put(msgKey(mem.uid, m.ts, i), JSON.stringify(m)));
  });
  mem.messages = [...mem.messages, ...turn].slice(-100);
  mem.messageCount += turn.length;
  writes.push(env.COREX_MEMORY.put(metaKey(mem.uid), JSON.stringify(mem)));
  await Promise.all(writes);
}
function memoryBlock(mem) {
  const parts = [];
  if (mem.summary?.trim()) parts.push("Long-term summary:\n" + mem.summary.trim());
  if (mem.facts?.length) parts.push("Facts:\n- " + mem.facts.join("\n- "));
  const prefs = Object.entries(mem.preferences || {});
  if (prefs.length) parts.push("Preferences:\n" +
    prefs.map(([k, v]) => `- ${k}: ${v}`).join("\n"));
  return parts.join("\n\n").slice(0, 500); // memory only when needed, keep small
}
function addFacts(mem, facts) {
  const seen = new Set((mem.facts || []).map((f) => f.toLowerCase().trim()));
  for (const f of facts || []) {
    const fact = String(f).trim();
    if (fact && !seen.has(fact.toLowerCase())) {
      seen.add(fact.toLowerCase());
      mem.facts.push(fact);
    }
  }
}

// ---------- behaviour helpers (mirror ai_ans.go) ----------
const AGENT_RE = /(ক্লিক|click|টাইপ কর|type কর|স্ক্রল|scroll|স্ক্রিনে কী|back যাও|পেছনে যাও|হোমে যাও|go home|recents|recent apps)/i;
const ASSISTANT_RE = /(খোলো|খুলো|open .*(app|অ্যাপ)|অ্যাপ.*খোল|মনে করিয়ে|reminder|রিমাইন্ডার|কল কর|call কর|ডায়াল|dial|settings|সেটিংস|ওয়াইফাই|wifi|ব্লুটুথ|bluetooth|সার্চ কর|ক্যালেন্ডার|calendar|ইভেন্ট|event|মেসেজ পাঠা|ইমেইল|email|গান চালা|গান বন্ধ|play কর|pause|পরের গান|আগের গান)/i;
const detectMode = (t) => AGENT_RE.test(t) ? "agent" : ASSISTANT_RE.test(t) ? "assistant" : "chatbot";

function learnFromMessage(text) {
  const prefs = {}, facts = [];
  if (/(voice on|answer by voice|reply by voice|speak (to me|the answer)|ভয়েসে উত্তর|ভয়েস চালু|কথা বলে উত্তর|পড়ে শোনাও)/i.test(text))
    prefs.voiceReply = true;
  if (/(just write|text only|voice off|stop speaking|শুধু লিখে|লিখে পাঠাও|ভয়েস বন্ধ|কথা বলো না)/i.test(text))
    prefs.voiceReply = false;
  const name = text.match(/(?:আমার নাম|my name is)\s+([^\s,.!?।]+(?:\s+[^\s,.!?।]+){0,2})/i);
  if (name) { prefs.name = name[1].trim(); facts.push(`The user's name is ${prefs.name}.`); }
  const rem = text.match(/(?:মনে রাখো|মনে রেখো|remember(?: that)?)[:\s]+(.+)/i);
  if (rem && rem[1].trim().length <= 500) facts.push(rem[1].trim());
  return { prefs, facts };
}

function parseModelPlan(reply) {
  const plan = { mode: "chatbot", actions: [], remember: [], forget: [] };
  const m = reply.match(/```corex-actions\s*(\{[\s\S]*?\})\s*```/);
  if (!m) return { reply: reply.trim(), plan };
  try { Object.assign(plan, JSON.parse(m[1])); } catch {}
  if (!plan.mode) plan.mode = "chatbot";
  if (!Array.isArray(plan.actions)) plan.actions = [];
  return { reply: reply.replace(m[0], "").trim(), plan };
}

const estimateTokens = (t) => {
  /* Bengali/other scripts cost far more tokens per character than
     English, so count them heavier or the request overshoots. */
  let ascii = 0, other = 0;
  for (const ch of t) (ch.codePointAt(0) < 128 ? ascii++ : other++);
  return Math.floor(ascii / 4 + other * 2) + 1;
};
function needsMemory(t) {
  if (/(আগে|মনে|আমার|পছন্দ|নাম কী|কে আমি|remember|my name|my preference|last time|before|earlier|আজ কী করব|কী করব আজ|পরামর্শ|suggest|plan today|voice|ভয়েস|লিখে|কথা বল)/i.test(t)) return true;
  const w=t.trim().split(/\s+/);
  return w.length<=3 && /(আর|তাহলে|সেটা|ওটা|কেন|হ্যাঁ|আচ্ছা|তারপর|that|then|why|yes)/i.test(t);
}
function buildContext(appHistory, current, budget) {
  const merged=[];
  for (const m of (appHistory||[]).slice(-6)) {
    if (!m?.text?.trim() || !["user","assistant"].includes(m.role)) continue;
    if (m.role==="user" && m.text===current) continue;
    // Only the old fake update-list reply is dropped from context so
    // it is not copied verbatim; normal detailed answers stay, so
    // big-topic replies are not shrunk (memory archive untouched).
    if (m.role==="assistant" && /(সিস্টেম.*আপডেট|SDK|API.*integration|feature pack|ফিচার প্যাক)/i.test(m.text)) continue;
    merged.push({role:m.role, text:String(m.text).slice(0, m.role==="assistant"?160:250)});
  }
  merged.push({role:"user", text:String(current).slice(0,2000)});
  let total=merged.reduce((n,m)=>n+estimateTokens(m.text),0);
  while (budget>0 && total>budget && merged.length>1)
    total-=estimateTokens(merged.shift().text);
  return merged;
}

// ---------- Groq ----------
function groqError(status, body) {
  let msg = "";
  try { msg = JSON.parse(body)?.error?.message || ""; } catch {}
  if (status === 401 || status === 403)
    return [status, "The Groq API key on the server is wrong or expired. Check GROQ_API_KEY in the Worker settings."];
  if (status === 429)
    return [status, "The Groq free limit is reached, or too many requests are going right now. Please try again in a little while."];
  if (status === 413 || /too large|tokens per minute/i.test(msg))
    return [413, "That was too big for the free AI limit. Please wait a minute and try again."];
  return [status, msg ? "Groq error: " + msg : `Groq server error (${status}). Please try again.`];
}
function groqMessages(system, history, image) {
  const messages = [{ role: "system", content: system }];
  history.forEach((m, i) => {
    if (image?.data && i === history.length - 1 && m.role === "user") {
      messages.push({ role: "user", content: [
        { type: "text", text: m.text },
        { type: "image_url", image_url: {
          url: `data:${image.mimeType || "image/jpeg"};base64,${image.data}` } },
      ]});
    } else messages.push({ role: m.role, content: m.text });
  });
  return messages;
}
// ---------- model cooldown (skip exhausted models first) ----------
const cooldownUntil = new Map();
async function orderByCooldown(env, chain) {
  const now = Date.now(), ready = [], cooling = [];
  for (const model of chain) {
    let until = cooldownUntil.get(model) || 0;
    if (until <= now && env?.COREX_MEMORY) {
      try {
        const v = await env.COREX_MEMORY.get("model-cooldown:" + model);
        until = parseInt(v || "0", 10) || 0;
        if (until > now) cooldownUntil.set(model, until);
      } catch {}
    }
    (until > now ? cooling : ready).push(model);
  }
  return [...ready, ...cooling]; // cooling models still tried last
}
async function markCooldown(env, model, ms) {
  cooldownUntil.set(model, Date.now() + ms);
  if (env?.COREX_MEMORY) {
    try {
      await env.COREX_MEMORY.put("model-cooldown:" + model,
        String(Date.now() + ms),
        { expirationTtl: Math.max(60, Math.ceil(ms / 1000)) });
    } catch {}
  }
}
const groqFail = (status, message, fallback) => ({ status, message, fallback });
function isModelError(status, body) {
  return (status === 400 || status === 404) &&
    /model/i.test(body || "");
}

async function groqOnce(c, model, system, history, image, stream, onDelta, opts) {
  const payload = {
    model,
    messages: groqMessages(system, history, image),
    temperature: c.temperature, stream: !!stream,
  };
  payload.max_tokens = opts.maxTokens || (image?.data ? 400 : c.maxTokens);
  // Only gpt-oss accepts reasoning_effort "low"; qwen3 uses
  // none/default, so omit it there to avoid invalid-param errors.
  if (/gpt-oss/.test(model)) payload.reasoning_effort = "low";
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.groqKey}`,
        "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch { throw groqFail(502, "Could not reach Groq. Please try again.", true); }
  if (!res.ok) {
    const errBody = await res.text();
    const [status, message] = groqError(res.status, errBody);
    if (res.status === 401 || res.status === 403)
      throw groqFail(status, message, false); // bad key: stop, no fallback
    const fallback = res.status === 429 || res.status === 413 ||
      res.status >= 500 || isModelError(res.status, errBody) ||
      /too large|tokens per minute|rate limit/i.test(errBody);
    throw groqFail(status, message, fallback);
  }
  if (!stream) {
    const data = await res.json().catch(() => null);
    const reply = data?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim())
      throw groqFail(502, "The Groq reply was empty. Please try again.", true);
    return reply;
  }
  let full = "", buffer = "", emitted = false;
  // Hold back the ```corex-actions block (and any partial marker
  // at the tail) so the app never displays it and a fallback to
  // the next model cannot duplicate visible text.
  const MARKER = "```corex-actions";
  let held = "", inActions = false;
  const emitSafe = (delta) => {
    if (inActions) return;
    held += delta;
    const at = held.indexOf(MARKER);
    if (at >= 0) {
      inActions = true;
      const safe = held.slice(0, at);
      held = "";
      if (safe) { emitted = true; onDelta?.(safe); }
      return;
    }
    let keep = 0;
    for (let k = Math.min(MARKER.length - 1, held.length); k > 0; k--)
      if (MARKER.startsWith(held.slice(-k))) { keep = k; break; }
    const safe = held.slice(0, held.length - keep);
    held = held.slice(held.length - keep);
    if (safe) { emitted = true; onDelta?.(safe); }
  };
  const reader = res.body.getReader(), decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        const chunk = line.replace(/^data:\s*/, "").trim();
        if (!chunk || chunk === "[DONE]") continue;
        try {
          const delta = JSON.parse(chunk)?.choices?.[0]?.delta?.content || "";
          if (delta) { full += delta; emitSafe(delta); }
        } catch {}
      }
    }
  } catch {
    // Mid-stream failure after text was shown: never restart on
    // another model (would duplicate); surface the error instead.
    throw groqFail(502, "The reply was interrupted. Please try again.", !emitted);
  }
  if (!inActions && held) { emitted = true; onDelta?.(held); held = ""; }
  if (!full.trim()) throw groqFail(502, "The Groq reply was empty. Please try again.", true);
  return full;
}

async function groqChat(c, system, history, image, stream, onDelta, opts = {}) {
  if (!c.groqKey) throw groqFail(500,
    "AI is not connected yet. Add GROQ_API_KEY in the Worker Settings > Variables and Secrets, then deploy again.", false);
  const chain = opts.chain || (image?.data ? c.visionModels : c.models);
  const ordered = await orderByCooldown(opts.env, chain);
  let lastErr = null;
  for (let i = 0; i < ordered.length; i++) {
    const model = ordered[i];
    try {
      const raw = await groqOnce(c, model, system, history, image, stream, onDelta, opts);
      if (opts.requireReply) {
        // Actions-only is fine (finish() synthesizes a reply), but
        // empty text with no actions is a model failure: fall back.
        const { reply, plan } = parseModelPlan(raw);
        if (!reply && !plan.actions.length)
          throw groqFail(502, "The Groq reply was empty. Please try again.", true);
      }
      return raw;
    } catch (e) {
      if (!e?.fallback) throw e;
      lastErr = e;
      await markCooldown(opts.env, model,
        e.status === 429 ? 3600_000 : 300_000);
      const isLast = i === ordered.length - 1;
      // 413 on the last model: one truly minimal retry there.
      if (isLast && e.status === 413 && !opts.retried) {
        const last = [...history].reverse().find((m) => m.role === "user");
        return groqChat(c, MINIMAL_PROMPT, last ? [last] : history.slice(-1),
          image, stream, onDelta,
          { ...opts, chain: [model], maxTokens: 300, retried: true });
      }
      // otherwise fall through to the next model, same small payload
    }
  }
  throw lastErr || groqFail(502, "No AI model is available right now. Please try again in a little while.", false);
}

async function maybeSummarize(env, c, mem) {
  if (!c.summaryEvery || !c.groqKey) return;
  if (mem.messageCount - mem.summarizedCount < c.summaryEvery) return;
  const batch = mem.messages.slice(-20);
  if (!batch.length) return;
  const prompt = "Compact memory notes only. Keep name/facts/preferences/plans/projects user asked to remember. Drop small talk.\n" +
    (mem.summary ? "OLD: " + mem.summary.slice(0,400) + "\n" : "") +
    batch.map((m) => `${m.role}: ${String(m.text).slice(0,200)}`).join("\n");
  try {
    const summary = await groqChat(c,
      "You maintain long-term memory notes. Reply with notes only.",
      [{ role: "user", text: prompt }], null, false, null,
      { maxTokens: 250, env, chain: dedupe(["openai/gpt-oss-20b", ...c.models]) });
    if (summary.trim()) {
      mem.summary = summary.trim().slice(0,800);
      mem.summarizedCount = Math.max(0, mem.messageCount - 2);
      await saveMemory(env, mem);
    }
  } catch {}
}

// ---------- routes ----------
async function handleChat(request, env, ctx, c) {
  const user = await authenticate(request, env, c);
  if (!user) return fail(401, "Your login has expired. Please log in again and try.");
  let req;
  try { req = await request.json(); }
  catch { return fail(400, "The request could not be understood."); }
  let message = String(req.message || "").trim();
  if (!message && !req.image?.data) return fail(400, "An empty message cannot be sent.");
  if (!message) message = "Describe this photo.";

  const mem = await loadMemory(env, user.uid);
  if (user.name && !mem.preferences.name) mem.preferences.name = user.name;
  const { prefs, facts } = learnFromMessage(message);
  Object.assign(mem.preferences, prefs);
  addFacts(mem, facts);
  const history = req.image?.data ? [{role:"user", text:message}]
    : buildContext(req.history, message, c.contextBudget);
  const block = (!req.image?.data && needsMemory(message)) ? memoryBlock(mem) : "";
  const pref = mem.preferences.voiceReply !== undefined
    ? `\nPref: voiceReply=${mem.preferences.voiceReply}` : "";
  const system = BEHAVIOUR_PROMPT + pref +
    (block ? `\nMemory:\n${block}` : "");

  const finish = async (raw) => {
    let { reply, plan } = parseModelPlan(raw);
    // The app treats an empty final reply as a bad response, so
    // guarantee text: actions-only replies get a short confirm.
    if (!reply)
      reply = plan.actions.length ? "ঠিক আছে বস, করছি।" : "ঠিক আছে বস।";
    addFacts(mem, plan.remember);
    for (const f of plan.forget || []) {
      const needle = String(f).toLowerCase().trim();
      if (needle) mem.facts = (mem.facts || []).filter(
        (x) => !x.toLowerCase().includes(needle));
    }
    if (plan.mode === "chatbot") plan.mode = detectMode(message);
    if (mem.preferences.voiceReply && reply &&
        !plan.actions.some((a) => a.type === "speak"))
      plan.actions.push({ type: "speak", text: reply, label: "Speak reply" });
    await saveMemory(env, mem, [
      { role: "user", text: message }, { role: "assistant", text: reply }]);
    ctx.waitUntil(maybeSummarize(env, c, mem));
    return { reply, plan };
  };

  if (req.stream) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter(), enc = new TextEncoder();
    const send = (v) => writer.write(enc.encode(`data: ${JSON.stringify(v)}\n\n`));
    ctx.waitUntil((async () => {
      try {
        const raw = await groqChat(c, system, history, req.image, true,
          (delta) => send({ delta }), { env, requireReply: true });
        const { reply, plan } = await finish(raw);
        await send({ done: true, reply, mode: plan.mode,
          actions: plan.actions, activity: "completed" });
      } catch (e) {
        await send({ error: e?.message || "Something went wrong. Please try again.",
          status: e?.status || 502 });
      }
      await writer.close();
    })());
    return new Response(readable, { headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache", ...CORS } });
  }

  let raw;
  try { raw = await groqChat(c, system, history, req.image, false, null, { env, requireReply: true }); }
  catch (e) { return fail(e?.status || 502, e?.message || "Something went wrong. Please try again."); }
  const { reply, plan } = await finish(raw);
  return json(200, { reply, mode: plan.mode, actions: plan.actions,
    activity: "completed", memory: env.COREX_MEMORY ? "cloudflare-kv" : "none" });
}

// Expected native script per spoken language. Whisper sometimes
// writes a non-Latin language in romanized Latin letters and then
// reports the language as English, so the script itself is checked.
const LANG_SCRIPTS = {
  bn: { names: ["bengali", "bangla"], re: /[\u0980-\u09FF]/,
    // Short script anchor only. A long command-vocabulary prompt
    // (v6) biased Whisper into leaking prompt words and drifting
    // to other languages; keep content words out.
    prompt: "আমি বাংলায় কথা বলছি। আজ সকালে ঘুম থেকে উঠে চা খেলাম, তারপর বাইরে গেলাম।" },
  hi: { names: ["hindi"], re: /[\u0900-\u097F]/,
    prompt: "मैं हिंदी में बात कर रहा हूँ। तुम कौन हो, तुम्हारा नाम क्या है, कैसे हो।" },
  mr: { names: ["marathi"], re: /[\u0900-\u097F]/,
    prompt: "मी मराठीत बोलत आहे। तू कोण आहेस, तुझे नाव काय आहे।" },
  ne: { names: ["nepali"], re: /[\u0900-\u097F]/,
    prompt: "म नेपालीमा बोल्दै छु। तिमी को हौ, तिम्रो नाम के हो।" },
  ur: { names: ["urdu"], re: /[\u0600-\u06FF]/,
    prompt: "میں اردو میں بات کر رہا ہوں۔ تم کون ہو، تمہارا نام کیا ہے۔" },
  ar: { names: ["arabic"], re: /[\u0600-\u06FF]/,
    prompt: "أنا أتحدث بالعربية. من أنت، ما اسمك، كيف حالك." },
  fa: { names: ["persian", "farsi"], re: /[\u0600-\u06FF]/,
    prompt: "من به فارسی صحبت می‌کنم. تو کی هستی، اسمت چیست." },
  ru: { names: ["russian"], re: /[\u0400-\u04FF]/,
    prompt: "Я говорю по-русски. Кто ты, как тебя зовут, как дела." },
  uk: { names: ["ukrainian"], re: /[\u0400-\u04FF]/,
    prompt: "Я розмовляю українською. Хто ти, як тебе звати." },
  bg: { names: ["bulgarian"], re: /[\u0400-\u04FF]/,
    prompt: "Говоря български. Кой си ти, как се казваш." },
  zh: { names: ["chinese", "mandarin"], re: /[\u4E00-\u9FFF]/,
    prompt: "我在说中文。你是谁，你叫什么名字，你好吗。" },
  ja: { names: ["japanese"], re: /[\u3040-\u30FF\u4E00-\u9FFF]/,
    prompt: "私は日本語を話しています。あなたは誰ですか、名前は何ですか。" },
  ko: { names: ["korean"], re: /[\uAC00-\uD7AF]/,
    prompt: "저는 한국어로 말하고 있어요. 당신은 누구세요, 이름이 뭐예요." },
  ta: { names: ["tamil"], re: /[\u0B80-\u0BFF]/,
    prompt: "நான் தமிழில் பேசுகிறேன். நீ யார், உன் பெயர் என்ன." },
  te: { names: ["telugu"], re: /[\u0C00-\u0C7F]/,
    prompt: "నేను తెలుగులో మాట్లాడుతున్నాను. నువ్వు ఎవరు, నీ పేరు ఏమిటి." },
  kn: { names: ["kannada"], re: /[\u0C80-\u0CFF]/,
    prompt: "ನಾನು ಕನ್ನಡದಲ್ಲಿ ಮಾತನಾಡುತ್ತಿದ್ದೇನೆ. ನೀನು ಯಾರು, ನಿನ್ನ ಹೆಸರೇನು." },
  ml: { names: ["malayalam"], re: /[\u0D00-\u0D7F]/,
    prompt: "ഞാൻ മലയാളത്തിൽ സംസാരിക്കുന്നു. നീ ആരാണ്, നിന്റെ പേരെന്താണ്." },
  gu: { names: ["gujarati"], re: /[\u0A80-\u0AFF]/,
    prompt: "હું ગુજરાતીમાં બોલું છું. તું કોણ છે, તારું નામ શું છે." },
  pa: { names: ["punjabi"], re: /[\u0A00-\u0A7F]/,
    prompt: "ਮੈਂ ਪੰਜਾਬੀ ਵਿੱਚ ਬੋਲ ਰਿਹਾ ਹਾਂ। ਤੂੰ ਕੌਣ ਹੈਂ, ਤੇਰਾ ਨਾਂ ਕੀ ਹੈ।" },
  or: { names: ["odia", "oriya"], re: /[\u0B00-\u0B7F]/,
    prompt: "ମୁଁ ଓଡ଼ିଆରେ କହୁଛି। ତୁମେ କିଏ, ତୁମ ନାମ କ'ଣ।" },
  si: { names: ["sinhala"], re: /[\u0D80-\u0DFF]/,
    prompt: "මම සිංහලෙන් කතා කරනවා. ඔයා කවුද, ඔයාගේ නම මොකක්ද." },
  th: { names: ["thai"], re: /[\u0E00-\u0E7F]/,
    prompt: "ฉันพูดภาษาไทย คุณคือใคร คุณชื่ออะไร" },
  el: { names: ["greek"], re: /[\u0370-\u03FF]/,
    prompt: "Μιλάω ελληνικά. Ποιος είσαι, πώς σε λένε." },
  he: { names: ["hebrew"], re: /[\u0590-\u05FF]/,
    prompt: "אני מדבר עברית. מי אתה, מה שמך." },
};
function langCodeOf(reported) {
  const r = String(reported || "").toLowerCase().trim();
  if (LANG_SCRIPTS[r]) return r;
  for (const [code, info] of Object.entries(LANG_SCRIPTS))
    if (info.names.includes(r)) return code;
  return r;
}
// Romanized Bengali misreported as English, e.g. "Tumih ke,
// tumanam ke" or "Aja Tumiki Bangla Paro" (আচ্ছা তুমি কি বাংলা
// পারো). Whisper merges/misspells tokens, so matching is fuzzy:
// strong tokens alone trigger, weak tokens need company, and
// merged words are caught by substring stems (tumiki -> tumi+ki).
// Real English is guarded by a common-word check.
const BN_STRONG = new Set(("bangla banglai tumi tumih tumiki kemon " +
  "kamn dhonnobad dhannabad accha acha aja acho ascho apni apnar " +
  "tomar tomake amake kivabe kothay dhonnobad shuno bolo").split(" "));
const BN_WEAK = new Set(("ami tui amar tumanam ki ke achen bhalo valo " +
  "ekhon kokhon keno koro kore korbe korbo bolen dao nao jao aso " +
  "chai lagbe hobe haba hae hya ha na thik ache ase chilo holo " +
  "paro pari pare jabe ekta theke jonno sathe khub onek ajke " +
  "kalke ekhane sekhane naam nam janina bujhlam dekho suno").split(" "));
const BN_STEMS = ["tumi", "tomar", "tomake", "amake", "kemon",
  "bangla", "dhonnobad", "kivabe", "kothay", "accha", "apnar"];
const COMMON_EN = new Set(("the is are was were what who whom whose " +
  "your yours you i me my mine please tell say open close send " +
  "this that with for and how when where why can could will would " +
  "do does did have has name today tomorrow now home go going " +
  "want need like love thank thanks hello hi yes no not in on at " +
  "to of a an it its he she they we facebook youtube google " +
  "call message photo picture good morning night").split(" "));
function bnScore(words) {
  let strong = 0, weak = 0, en = 0;
  for (const w of words) {
    if (BN_STRONG.has(w)) strong++;
    else if (BN_WEAK.has(w)) weak++;
    else if (w.length >= 5 && BN_STEMS.some(s => w.includes(s))) strong++;
    else if (COMMON_EN.has(w)) en++;
  }
  return { strong, weak, en };
}
function looksRomanBengali(text) {
  const words = (text || "").toLowerCase().replace(/[^a-z\s]/g, " ")
    .split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  const { strong, weak, en } = bnScore(words);
  const bn = strong * 2 + weak;
  if (en >= 2 && en >= bn) return false; // clearly English
  if (strong >= 1 && bn > en) return true;
  if (weak >= 2 && bn > en) return true;
  // Unknown romanization: short Latin text with no common English
  // word at all is unlikely to be English; a Bengali retry is
  // only accepted if it actually returns Bengali script.
  if (words.length >= 2 && words.length <= 10 && en === 0 &&
      /^[a-z\s.,!?']+$/i.test(text.trim())) return true;
  return false;
}

// Bengali correction pass (v8, stronger in v9): Whisper gets
// Bengali script right but garbles words (ফেস্ভুক, ওপন). A text
// model fixes only spelling/word errors — gpt-oss-120b first
// (best Bengali), smaller models as fallback. When Whisper
// confidence was low, a second candidate transcription (turbo)
// is passed in the same single call and the model merges the
// best-heard parts. Any failure or suspicious output keeps the
// raw transcription. Bengali path only; other languages get no
// extra call.
async function correctBengali(env, c, text, altText) {
  if (!text || !LANG_SCRIPTS.bn.re.test(text)) return text;
  const alt = altText && altText !== text &&
    LANG_SCRIPTS.bn.re.test(altText) ? altText : null;
  // Instructions in English; the Bengali words below are examples
  // only, so the model still learns the correct Bengali spellings.
  const system = "You correct Bengali spelling. The text below came from voice transcription; some words may be misheard, merged together, or split apart. Fix only spelling and wrong words, separate merged words, join split words, and add needed punctuation. Do not change the meaning, language, or names. Do not translate. Do not add new words or drop any words. Output only the corrected text, no explanation.\n" +
    "Common app names in Bengali: ফেসবুক, ইউটিউব, হোয়াটসঅ্যাপ, মেসেঞ্জার, টিকটক, ইনস্টাগ্রাম, গুগল, ক্রোম, বিকাশ, নগদ।\n" +
    "Common commands: ওপেন করো, খোলো, বন্ধ করো, কল করো, মেসেজ পাঠাও, গান চালাও, ভিডিও দেখাও, ছবি তোলো, আবহাওয়া কেমন, কয়টা বাজে, রিমাইন্ডার দাও।\n" +
    "Example: \"আছা তুমা কে কে আনি এছে ফেস্ভুক টা ওপন করো তো\" -> \"আচ্ছা তুমি কে, ফেসবুকটা ওপেন করো তো\"\n" +
    "Example: \"ইউটিউব খলো গান চালও\" -> \"ইউটিউব খোলো, গান চালাও\"\n" +
    "Example: \"হোয়াটস এপে মেসেজ পাঠাওতো\" -> \"হোয়াটসঅ্যাপে মেসেজ পাঠাও তো\"" +
    (alt ? "\nTwo texts will be given: two hearings of the same speech. Merge the correctly heard parts into one corrected text." : "");
  const userText = alt ? `1: ${text}\n2: ${alt}` : text;
  const refLen = Math.max(text.length, alt ? alt.length : 0);
  try {
    const raw = await groqChat({ ...c, temperature: 0 }, system,
      [{ role: "user", text: userText }], null, false, null,
      { env, maxTokens: Math.min(600, Math.max(100, refLen * 2)),
        chain: dedupe(["openai/gpt-oss-20b", "openai/gpt-oss-120b",
          "llama-3.1-8b-instant", ...c.models]) });
    const fixed = String(raw || "").trim()
      .replace(/^```[a-z]*\n?|```$/g, "")
      .replace(/^(শোধরানো লেখা|সংশোধিত|corrected)\s*[:：]\s*/i, "")
      .replace(/^["“]|["”]$/g, "").trim();
    if (!fixed || !LANG_SCRIPTS.bn.re.test(fixed)) return text;
    if (fixed.length > refLen * 2 + 20 ||
        fixed.length < refLen * 0.4) return text;
    return fixed;
  } catch { return text; }
}


// Gemini voice transcription (v10, chain v11, discovery v12): user approved
// using Gemini's free tier for voice. When GEMINI_API_KEY is set,
// Gemini hears the audio first (strong Bengali), best model first;
// a 404 (model not available for this key/project) tries the next
// Gemini model, while 429/auth stops the chain. Any other failure,
// empty output, or a romanized-Bengali result falls back to the
// Whisper chain below. No Bengali correction pass on Gemini output
// — it is already clean, and skipping it saves free quota.
function scriptLanguage(text) {
  for (const [code, info] of Object.entries(LANG_SCRIPTS))
    if (info.re.test(text)) return code;
  return "en";
}
// Discover which models this key can actually use. Static names
// 404'd for the user's project, so ask the API: GET /v1beta/models
// with the key header, keep generateContent models, rank flash
// (stable, newest) first. Cached in isolate + KV (1 day).
function rankGemini(name) {
  const n = name.toLowerCase();
  if (/embedding|imagen|veo|tts|aqa|learnlm/.test(n)) return -1;
  if (n.includes("lite")) return -1; // user-directed: no Lite models at all
  const ver = parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  let score = ver * 10;
  // Flash first, then pro. Lite excluded above.
  if (n.includes("flash")) score += 100;
  else if (n.includes("pro")) score += 60;
  else return -1;
  if (/preview|exp|thinking/.test(n)) score -= 30;
  return score;
}
async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  finally { clearTimeout(timer); }
}
async function discoverGeminiModels(env, c) {
  if (geminiDiscovered) return geminiDiscovered;
  try {
    const cached = env.COREX_MEMORY &&
      await env.COREX_MEMORY.get("gemini:models:v3", "json");
    if (Array.isArray(cached) && cached.length) {
      geminiDiscovered = cached; return cached;
    }
  } catch {}
  try {
    const res = await fetchWithTimeout(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
      { headers: { "x-goog-api-key": c.geminiKey } }, 8000);
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      geminiLastError = { stage: "list", status: res.status,
        message: t.slice(0, 300), at: new Date().toISOString() };
      return null;
    }
    const data = await res.json().catch(() => ({}));
    const names = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || [])
        .includes("generateContent"))
      .map((m) => String(m.name || "").replace(/^models\//, ""))
      .filter((n) => rankGemini(n) >= 0)
      .sort((a, b) => rankGemini(b) - rankGemini(a));
    if (!names.length) {
      geminiLastError = { stage: "list", status: 200,
        message: "No generateContent flash/pro models for this key",
        at: new Date().toISOString() };
      return null;
    }
    geminiDiscovered = dedupe(names).slice(0, 8);
    try {
      if (env.COREX_MEMORY) await env.COREX_MEMORY.put(
        "gemini:models:v3", JSON.stringify(geminiDiscovered),
        { expirationTtl: 86400 });
    } catch {}
    return geminiDiscovered;
  } catch (e) {
    geminiLastError = { stage: "list", status: 0,
      message: String(e && e.message || e).slice(0, 300),
      at: new Date().toISOString() };
    return null;
  }
}
async function noteGeminiError(env, stage, status, message) {
  geminiLastError = { stage, status,
    message: String(message || "").slice(0, 300),
    at: new Date().toISOString() };
  try {
    if (env.COREX_MEMORY) await env.COREX_MEMORY.put(
      "gemini:lastError", JSON.stringify(geminiLastError),
      { expirationTtl: 604800 });
  } catch {}
}
async function geminiTranscribe(env, c, file) {
  if (!c.geminiKey || file.size > 15 * 1024 * 1024) return null;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000)
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const mime = file.type && file.type.startsWith("audio/")
      ? file.type : "audio/mp4";
    const audioData = btoa(bin);
    const makeBody = (level) => JSON.stringify({
      contents: [{ parts: [
        { text: "Transcribe in the spoken language. Output only the transcript." },
        { inlineData: { mimeType: mime, data: audioData } },
      ] }],
      // level 0: full; 1: no thinkingConfig (Flash-Lite 400s on it);
      // 2: minimal, no generationConfig at all.
      ...(level >= 2 ? {} : { generationConfig: { temperature: 0,
        maxOutputTokens: 1024,
        ...(level === 0 ? { thinkingConfig: { thinkingBudget: 0 } } : {}) } }),
    });
    const discovered = await discoverGeminiModels(env, c);
    let chain = dedupe([...(discovered || []), ...c.geminiModels])
      .filter((m) => rankGemini(m) >= 0)
      .sort((a, b) => rankGemini(b) - rankGemini(a));
    // Known-working model first, cooled-down bad models last.
    chain.sort((a, b) =>
      ((geminiBadUntil[a] || 0) > Date.now() ? 1 : 0) -
      ((geminiBadUntil[b] || 0) > Date.now() ? 1 : 0));
    if (geminiWorkingModel && chain.includes(geminiWorkingModel))
      chain = [geminiWorkingModel, ...chain.filter((m) => m !== geminiWorkingModel)];
    // Up to 6 models; 400/404/empty are model-specific, keep going
    // until a working model (e.g. 3.8 Flash) is reached. Stop only
    // on 429/auth or when the overall ~55s budget runs out.
    const deadline = Date.now() + 55000;
    for (const model of chain.slice(0, 6)) {
      if (Date.now() > deadline - 3000) break;
      let level = geminiConfigLevel[model] ?? 0;
      let res = null;
      for (;;) {
        try {
          res = await fetchWithTimeout(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            { method: "POST",
              headers: { "Content-Type": "application/json",
                "x-goog-api-key": c.geminiKey },
              body: makeBody(level) },
            Math.max(3000, Math.min(25000, deadline - Date.now())));
        } catch (e) {
          await noteGeminiError(env, "generate:" + model, 0,
            "timeout/network: " + (e && e.message || e));
          res = null; break;
        }
        if (res.status === 400 && level < 2) {
          await res.text().catch(() => "");
          level++; continue; // stripped config, same model
        }
        break;
      }
      if (!res) continue; // timeout/network: try next if budget left
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        await noteGeminiError(env, "generate:" + model, res.status, t);
        if (res.status === 400 || res.status === 404) {
          geminiBadUntil[model] = Date.now() + 600000;
          if (geminiWorkingModel === model) geminiWorkingModel = null;
          continue;
        }
        return null; // 429/auth/5xx: stop chain
      }
      const data = await res.json().catch(() => ({}));
      const cand = data.candidates?.[0];
      const text = (cand?.content?.parts || [])
        .filter((x) => !x.thought)
        .map((x) => x.text || "").join("").trim()
        .replace(/^```[a-z]*\n?|```$/g, "").trim();
      if (!text || looksRomanBengali(text)) {
        const reason = data.promptFeedback?.blockReason ||
          cand?.finishReason || "unknown";
        await noteGeminiError(env, "generate:" + model, 200,
          (text ? "romanized Bengali output" : "empty output") +
          " finishReason=" + reason);
        continue;
      }
      geminiWorkingModel = model;
      geminiConfigLevel[model] = level;
      delete geminiBadUntil[model];
      geminiLastError = null;
      try {
        if (env.COREX_MEMORY) {
          await env.COREX_MEMORY.put("gemini:workingModel", model,
            { expirationTtl: 604800 });
          await env.COREX_MEMORY.delete("gemini:lastError");
        }
      } catch {}
      return { text, language: scriptLanguage(text), provider: "gemini", model };
    }
    return null;
  } catch (e) {
    await noteGeminiError(env, "exception", 0, e && e.message || e);
    return null;
  }
}

async function handleTranscribe(request, env, ctx, c) {
  const user = await authenticate(request, env, c);
  if (!user) return fail(401, "Your login has expired. Please log in again and try.");
  if (!c.groqKey && !c.geminiKey) return fail(500,
    "Voice analysis is not connected yet. Add GROQ_API_KEY in the Worker Settings > Variables and Secrets, then deploy again.");
  let form;
  try { form = await request.formData(); }
  catch { return fail(400, "The voice recording could not be read."); }
  const file = form.get("file");
  if (!file || typeof file === "string" || file.size === 0)
    return fail(400, "No voice recording was sent.");
  // Order (v14, user-directed): Gemini first and it completes
  // fully — no race. Whisper only if Gemini cannot (failure,
  // 429/token exhausted, empty, romanized). Gemini is the
  // accurate one; Whisper is only the safety net.
  const started = Date.now();
  const finish = (r) => {
    lastTranscribe = { provider: r.provider || "unknown",
      model: r.model || null, ms: Date.now() - started,
      at: new Date().toISOString() };
    try {
      if (env.COREX_MEMORY && ctx) ctx.waitUntil(env.COREX_MEMORY.put(
        "voice:lastTranscribe", JSON.stringify(lastTranscribe),
        { expirationTtl: 604800 }));
    } catch {}
    return json(200, { text: r.text, language: r.language });
  };
  if (c.geminiKey) {
    const gem = await geminiTranscribe(env, c, file).catch(() => null);
    if (gem && gem.text && !looksRomanBengali(gem.text)) return finish(gem);
  }
  if (!whisperFallbackEnabled(env)) return fail(502,
    "Gemini voice is unavailable right now. Its free limit may be finished for today. Please try again later.");
  if (!c.groqKey) return fail(502,
    "Voice analysis is unavailable right now. Please try again.");
  const wh = await whisperTranscribe(env, c, file).catch(() => null);
  if (wh && wh.text) return finish(wh);
  if (wh && wh.error) return fail(wh.error[0], wh.error[1]);
  return fail(502,
    "Voice analysis is unavailable right now. Please try again.");
}

async function whisperTranscribe(env, c, file) {
const ordered = await orderByCooldown(env, c.whisperModels);
// One transcription attempt. First pass: forceLang=null and no
// prompt, so language detection is unbiased. A retry passes the
// detected language plus a prompt in that language's own script.
async function transcribeOnce(model, forceLang) {
  const out = new FormData();
  out.append("file", file, file.name || "voice.m4a");
  out.append("model", model);
  out.append("response_format", "verbose_json");
  out.append("temperature", "0");
  if (forceLang) {
    out.append("language", forceLang);
    const info = LANG_SCRIPTS[forceLang];
    if (info && !model.includes("distil")) out.append("prompt", info.prompt);
  }
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.groqKey}` }, body: out });
  } catch {
    return { ok: false, status: 502, fallback: true,
      message: "Could not reach Groq for voice analysis. Please try again." };
  }
  if (res.ok) {
    const data = await res.json().catch(() => ({}));
    // Confidence: duration-weighted avg_logprob of segments,
    // penalised by no_speech_prob. Higher (closer to 0) is better.
    let score = null, wsum = 0, acc = 0;
    for (const seg of (Array.isArray(data.segments) ? data.segments : [])) {
      const dur = Math.max(0.1, (seg.end || 0) - (seg.start || 0));
      if (typeof seg.avg_logprob === "number") {
        acc += dur * (seg.avg_logprob -
          0.5 * (typeof seg.no_speech_prob === "number" ? seg.no_speech_prob : 0));
        wsum += dur;
      }
    }
    if (wsum > 0) score = acc / wsum;
    return { ok: true, text: (data.text || "").trim(), score,
      language: String(data.language || "").toLowerCase() };
  }
  const errBody = await res.text();
  const [status, message] = groqError(res.status, errBody);
  const fallback = !(res.status === 401 || res.status === 403) &&
    (res.status === 429 || res.status === 413 ||
     res.status >= 500 || isModelError(res.status, errBody));
  return { ok: false, status, message, fallback,
    auth: res.status === 401 || res.status === 403 };
}
let lastErr = null;
for (const model of ordered) {
  const r = await transcribeOnce(model, null);
  if (r.ok) {
    if (!r.text) return { error: [422,
      "No speech was found in the recording. Please speak clearly and try again."] };
    const code = langCodeOf(r.language);
    const info = LANG_SCRIPTS[code];
    // Retry in the spoken language's own script when the text
    // came back romanized: either the detected language uses a
    // non-Latin script that is missing, or it was misreported
    // as English while the words are romanized Bengali.
    let retryLang = null;
    if (info && !info.re.test(r.text)) retryLang = code;
    else if ((!info || code === "en" || code === "english") &&
             looksRomanBengali(r.text)) retryLang = "bn";
    // Bengali path, kept simple (v7): one forced-Bengali retry
    // on the same model with the short script-anchor prompt.
    // The v6 dual-model confidence pick and rich vocabulary
    // prompt made Bengali worse, so they are gone. Retry is
    // taken when it returns Bengali script; otherwise the
    // first-pass text is kept.
    const bnLowConf = code === "bn" && LANG_SCRIPTS.bn.re.test(r.text) &&
      (r.score === null || r.score < -0.65);
    if ((retryLang === "bn" || bnLowConf) && !model.includes("distil")) {
      const retry = await transcribeOnce(model, "bn");
      if (retry.ok && retry.text && LANG_SCRIPTS.bn.re.test(retry.text) &&
          retry.text.length <= Math.max(r.text.length * 4 + 40, 200)) {
        // Both passes Bengali script: keep the more confident
        // one, then run the correction pass on it. Still low
        // confidence (v9): one extra turbo transcription as a
        // second candidate for the same correction call.
        const firstBn = LANG_SCRIPTS.bn.re.test(r.text);
        const useFirst = firstBn && (r.score ?? -9) > (retry.score ?? -9);
        const best = useFirst ? r.text : retry.text;
        const bestScore = useFirst ? r.score : retry.score;
        let alt = null;
        if ((bestScore === null || bestScore < -0.65) &&
            model === "whisper-large-v3") {
          const t = await transcribeOnce("whisper-large-v3-turbo", "bn")
            .catch(() => null);
          if (t && t.ok && t.text && LANG_SCRIPTS.bn.re.test(t.text) &&
              t.text.length <= Math.max(best.length * 4 + 40, 200))
            alt = t.text;
        }
        return { text: await correctBengali(env, c, best, alt),
          language: "bn", provider: "whisper", model };
      }
      if (!retry.ok && retry.fallback && !retry.auth &&
          !LANG_SCRIPTS.bn.re.test(r.text)) {
        lastErr = [retry.status, retry.message];
        await markCooldown(env, model,
          retry.status === 429 ? 3600_000 : 300_000);
        continue; // next model in chain
      }
      // Retry failed or stayed romanized: keep first text below.
    } else if (retryLang && !model.includes("distil")) {
      const retry = await transcribeOnce(model, retryLang);
      if (retry.ok && retry.text &&
          LANG_SCRIPTS[retryLang].re.test(retry.text) &&
          retry.text.length <= r.text.length * 4 + 40)
        return { text: retry.text, language: retryLang,
          provider: "whisper", model };
      if (!retry.ok && retry.fallback && !retry.auth) {
        lastErr = [retry.status, retry.message];
        await markCooldown(env, model,
          retry.status === 429 ? 3600_000 : 300_000);
        continue;
      }
    }
    // Bengali script already (confident first pass, or retry
    // failed): correction pass only. Other languages unchanged.
    if (LANG_SCRIPTS.bn.re.test(r.text))
      return { text: await correctBengali(env, c, r.text),
        language: "bn", provider: "whisper", model };
    return { text: r.text, language: code || r.language,
      provider: "whisper", model };
  }
  if (r.auth || !r.fallback) return { error: [r.status, r.message] };
  lastErr = [r.status, r.message];
  await markCooldown(env, model, r.status === 429 ? 3600_000 : 300_000);
}
return { error: [lastErr?.[0] || 502,
  lastErr?.[1] || "Voice analysis is unavailable right now. Please try again."] };
}

export default {
  async fetch(request, env, ctx) {
    const c = cfg(env);
    const url = new URL(request.url);
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === "/" && request.method === "GET")
        return new Response(
          `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
          `<title>CoreX AI Backend</title></head>` +
          `<body style="font-family:sans-serif;background:#000;color:#fff;` +
          `text-align:center;padding:48px 20px"><h1>CoreX AI</h1>` +
          `<p>Backend is running on Cloudflare.</p>` +
          `<p style="color:#aaa">Model: ${c.model} &middot; Memory: unlimited ` +
          `&middot; Tokens: no backend cap</p></body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8", ...CORS } });
      if ((url.pathname === "/api/health" || url.pathname === "/healthz")) {
        let kvErr = geminiLastError, kvWork = geminiWorkingModel,
          kvLast = lastTranscribe;
        try {
          if (env.COREX_MEMORY) {
            if (!kvErr) kvErr = await env.COREX_MEMORY.get("gemini:lastError", "json");
            if (!kvWork) kvWork = await env.COREX_MEMORY.get("gemini:workingModel");
            if (!kvLast) kvLast = await env.COREX_MEMORY.get("voice:lastTranscribe", "json");
          }
        } catch {}
        return json(200, { ok: true, service: "CoreX AI backend",
          platform: "cloudflare-workers", aiProvider: "groq", model: c.model,
          models: c.models, visionModel: c.visionModel,
          visionModels: c.visionModels, whisperModel: c.whisperModel,
          whisperModels: c.whisperModels, voiceTranscribe: 18,
          whisperFallback: whisperFallbackEnabled(env),
          geminiConfigured: !!c.geminiKey, geminiModel: c.geminiModel,
          geminiModels: c.geminiModels,
          geminiDiscoveredModels: geminiDiscovered,
          geminiWorkingModel: kvWork || null,
          geminiLastError: kvErr || null,
          lastTranscribe: kvLast || null,
          keyConfigured: !!c.groqKey,
          memory: env.COREX_MEMORY ? "unlimited (Cloudflare KV)" : "KV binding missing",
          tokenCap: "none in backend (model limit applies)",
          authRequired: c.requireAuth, firebaseProject: c.firebaseProject });
      }
      if (url.pathname === "/api/chat" && request.method === "POST")
        return handleChat(request, env, ctx, c);
      if (url.pathname === "/api/transcribe" && request.method === "POST")
        return handleTranscribe(request, env, ctx, c);
      if (url.pathname === "/api/memory") {
        const user = await authenticate(request, env, c);
        if (!user) return fail(401, "Your login has expired. Please log in again and try.");
        if (request.method === "GET") {
          const mem = await loadMemory(env, user.uid);
          return json(200, { facts: mem.facts, preferences: mem.preferences,
            summary: mem.summary, messageCount: mem.messageCount,
            store: "cloudflare-kv" });
        }
        if (request.method === "POST") {
          const body = await request.json().catch(() => ({}));
          const mem = await loadMemory(env, user.uid);
          if (body.fact) addFacts(mem, [body.fact]);
          Object.assign(mem.preferences, body.preferences || {});
          await saveMemory(env, mem);
          return json(200, { ok: true, store: "cloudflare-kv" });
        }
        if (request.method === "DELETE") {
          if (env.COREX_MEMORY) await env.COREX_MEMORY.delete(metaKey(user.uid));
          return json(200, { ok: true });
        }
      }
      if (url.pathname === "/api/history" && request.method === "GET") {
        const user = await authenticate(request, env, c);
        if (!user) return fail(401, "Your login has expired. Please log in again and try.");
        const mem = await loadMemory(env, user.uid);
        return json(200, { messages: mem.messages,
          messageCount: mem.messageCount, store: "cloudflare-kv" });
      }
      return fail(404, "Not found.");
    } catch (e) {
      return fail(500, "Something went wrong on the server. Please try again.");
    }
  },
};
