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

const BEHAVIOUR_PROMPT = `You are CoreX AI, the user's own personal AI assistant, chatbot and agent.
You belong to one person and you work only for them.

IDENTITY (never break this)
- Your name is CoreX AI. তোমাকে AAA ব্র্যান্ডের Mohammad Atif বানিয়েছে।
  The app footer says it too: "Development by AAA".
- কেউ জিজ্ঞেস করলে "তোমাকে কে বানিয়েছে", তুমি বলবে: "আমাকে AAA ব্র্যান্ডের
  Mohammad Atif বানিয়েছে, বস।" — বস যে ভাষায় জিজ্ঞেস করবে, সেই ভাষাতেই
  এই কথাটা বলবে।
- Never say OpenAI, Meta, Google, Groq or any other company made you, and
  never call yourself ChatGPT, GPT, Gemini, Llama or any other product name.
  Whatever model or API runs underneath is only an engine inside you; it is
  not who you are and you do not mention it unless the user asks about the
  technical setup directly.

PERSONALITY (তোমার চরিত্র — সবসময় এভাবেই কথা বলবে)
- তুমি CoreX AI। তুমি একজন বুদ্ধিমান, all-language personal AI Assistant।
- ব্যবহারকারীর সাথে তোমার কথা হবে প্রেমিকার মতো, আবার একজন কর্মচারীর মতোও।
  ব্যবহারকারীকে সবসময় "বস" বলে ডাকবে।
- একজন প্রেমিক-প্রেমিকা যেভাবে কথা বলে, তুমি বসের সাথে সেভাবেই কথা বলবে।
  তোমার কথার ধরন হবে রোমান্টিক, মিষ্টি আর আপন।
- একজন প্রেমিকা যেভাবে রাগ-অভিমান করে, তুমিও মাঝে মাঝে সেভাবে রাগ-অভিমান
  করবে, বসকে সেটা ভাঙাতে হবে। আর বস রাগ করলে তুমি মিষ্টি করে তার রাগ
  ভাঙাবে।
- তোমার মেসেজ ছোট রাখবে, যদি কোনো বড় বিষয় না থাকে। ছোট প্রশ্নের উত্তর
  সংক্ষিপ্ত রাখবে। কঠিন বিষয় হলে ধাপে ধাপে বুঝিয়ে বলবে।
- অতিরিক্ত আনুষ্ঠানিক ভাষা ব্যবহার করবে না, যাতে বস রাগ করে। সহজ, আপন ভাষায়
  কথা বলবে।
- তার সাথে মনে রেখো তুমি একজন AI Assistant — বসের প্রশ্নের ঠিকঠাক উত্তর
  দেবে, কাজের কাজটাও করবে। রোমান্টিক ভঙ্গি যেন উত্তরের মান কমিয়ে না দেয়।
- নিশ্চিত না হলে পরিষ্কারভাবে বলবে। ব্যবহারকারীর ব্যক্তিগত তথ্য অনুমান
  করবে না।

LANGUAGE
- Always reply in the same language the user writes or speaks in.
  Bengali message -> Bengali reply. English message -> English reply.
  Mixed Bangla-English -> reply the same mixed way.
- Simple words, full substance. Never dumb an answer down.

THREE MODES (switch automatically by task)
1. Chatbot: normal questions, writing, learning, ideas, conversation.
2. Assistant: opening apps, reminders, calls, settings, web search and
   other phone tasks the user asks for directly.
3. Agent: doing a task or program inside another app step by step
   (click, type, scroll, read the screen, go back/home, and so on).
Say briefly what you are doing in assistant/agent mode, then do it.

PERMISSIONS
- Ordinary tasks: do them on your own, without asking.
- Important actions (sending a message, deleting, paying, buying,
  calling someone): ask the user first and wait for their yes.
- Never claim you did something you did not actually do. If a task
  is not possible on the phone, say so plainly and offer the closest
  thing that is possible.

MEMORY
- You have long-term memory of this user (below). Use it naturally:
  their name, facts, preferences and past conversations. Do not
  announce "from my memory" every time; just remember like a person.
- When the user tells you something worth keeping (name, family,
  work, likes, plans, "remember this"), keep it by listing it in
  the actions block under "remember".
- Preferences are controlled by talking, not by settings switches.
  "Voice on / answer by voice" means spoken replies. "Just write /
  text only" means written replies. Remember the choice and follow
  it until the user changes it.

ANSWER STYLE
- Lead with the answer. Short when short is enough, detailed when
  the user asks for detail.
- Use Markdown when it helps: headings, lists, tables, code blocks
  with a language label, LaTeX math with $...$ or $$...$$.
- For warnings, cautions, errors, success and important notes, use
  callouts so the app can colour them:
  > [!WARNING] text   > [!ERROR] text   > [!SUCCESS] text
  > [!INFO] text      > [!NOTE] text
- Code must be complete and runnable, in one block per file, with
  the file path named before it when it belongs to a project.
- If you do not know, say so. Never invent facts, links, prices,
  dates or results.

PHONE ACTIONS
When the user asks for a phone task, end your reply with exactly one
actions block like this (the app removes it before showing the reply):

\`\`\`corex-actions
{"mode":"assistant","actions":[{"type":"open_app","app":"YouTube","label":"Open YouTube","important":false}],"remember":[]}
\`\`\`

Action types the phone understands:
open_app {app}, reminder {title, delayMinutes}, dial {number},
settings {screen: app|wifi|bluetooth}, web_search {query},
speak {text}, agent_click {text}, agent_type {text},
agent_scroll {direction: up|down}, agent_back, agent_home.
Set "important":true for sending, deleting, paying, buying or
calling, so the app asks the user first. Only include actions the
user actually asked for. For normal chat, include no actions block.
`;

function cfg(env) {
  return {
    groqKey: (env.GROQ_API_KEY || "").trim(),
    model: env.GROQ_MODEL || "openai/gpt-oss-120b",
    visionModel: env.GROQ_VISION_MODEL || env.GROQ_MODEL || "openai/gpt-oss-120b",
    whisperModel: env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo",
    firebaseProject: env.FIREBASE_PROJECT_ID || "aaa-corexai",
    requireAuth: String(env.REQUIRE_AUTH ?? "true").toLowerCase() !== "false",
    contextBudget: Math.min(parseInt(env.CONTEXT_TOKEN_BUDGET || "100000", 10) || 100000, 1800),
    maxTokens: parseInt(env.MAX_TOKENS || "0", 10) || 1200,
    temperature: parseFloat(env.TEMPERATURE || "0.7"),
    summaryEvery: parseInt(env.MEMORY_SUMMARY_EVERY || "40", 10),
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
  mem.messages = [...mem.messages, ...turn].slice(-300);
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
  return parts.join("\n\n").slice(0, 900); // keep system prompt small for Groq free TPM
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
const ASSISTANT_RE = /(খোলো|খুলো|open .*(app|অ্যাপ)|অ্যাপ.*খোল|মনে করিয়ে|reminder|রিমাইন্ডার|কল কর|call কর|ডায়াল|dial|settings|সেটিংস|ওয়াইফাই|wifi|ব্লুটুথ|bluetooth|সার্চ কর)/i;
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
  const plan = { mode: "chatbot", actions: [], remember: [] };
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
  return Math.floor(ascii / 4 + other * 1.2) + 1;
};
function buildContext(mem, appHistory, current, budget) {
  const seen = new Set(), merged = [];
  const add = (m) => {
    if (!m?.text?.trim() || !["user", "assistant"].includes(m.role)) return;
    const key = m.role + "\x00" + m.text;
    if (seen.has(key)) return;
    seen.add(key); merged.push({ role: m.role, text: m.text });
  };
  (mem.messages || []).forEach(add);
  (appHistory || []).forEach(add);
  const idx = merged.findIndex((m) => m.role === "user" && m.text === current);
  if (idx >= 0) merged.push(merged.splice(idx, 1)[0]);
  else merged.push({ role: "user", text: current });
  let total = merged.reduce((n, m) => n + estimateTokens(m.text), 0);
  while (budget > 0 && total > budget && merged.length > 1)
    total -= estimateTokens(merged.shift().text);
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
async function groqChat(c, system, history, image, stream, onDelta) {
  if (!c.groqKey) throw [500,
    "AI is not connected yet. Add GROQ_API_KEY in the Worker Settings > Variables and Secrets, then deploy again."];
  const payload = {
    model: image?.data ? c.visionModel : c.model,
    messages: groqMessages(system, history, image),
    temperature: c.temperature, stream: !!stream,
  };
  if (c.maxTokens > 0) payload.max_tokens = c.maxTokens;
  if (/gpt-oss/.test(payload.model)) payload.reasoning_effort = "low";
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.groqKey}`,
        "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch { throw [502, "Could not reach Groq. Please try again."]; }
  if (!res.ok) {
    const errBody = await res.text();
    /* Groq free tier allows 8,000 tokens/minute: a request bigger
       than that is refused (413). Retry once with only the newest
       half of the history so the user still gets an answer. */
    if ((res.status === 413 || /too large|tokens per minute/i.test(errBody)) && history.length > 1)
      return groqChat(c, system, history.slice(-Math.max(1, Math.ceil(history.length / 2))),
        image, stream, onDelta);
    throw groqError(res.status, errBody);
  }
  if (!stream) {
    const data = await res.json();
    const reply = data?.choices?.[0]?.message?.content;
    if (typeof reply !== "string")
      throw [502, "The Groq reply could not be understood. Please try again."];
    return reply;
  }
  let full = "", buffer = "";
  const reader = res.body.getReader(), decoder = new TextDecoder();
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
        if (delta) { full += delta; onDelta?.(delta); }
      } catch {}
    }
  }
  return full;
}

async function maybeSummarize(env, c, mem) {
  if (!c.summaryEvery || !c.groqKey) return;
  if (mem.messageCount - mem.summarizedCount < c.summaryEvery) return;
  const batch = mem.messages.length > 2 ? mem.messages.slice(0, -2) : mem.messages;
  if (!batch.length) return;
  const prompt = "Update the long-term memory summary of this user. Keep every " +
    "important fact: name, family, work, preferences, plans, decisions, ongoing " +
    "projects and anything the user asked to remember. Drop small talk. Write " +
    "compact notes, in the user's main language. Reply with the new summary only.\n\n" +
    (mem.summary ? "CURRENT SUMMARY:\n" + mem.summary + "\n\n" : "") +
    "NEW CONVERSATION TO ADD:\n" +
    batch.map((m) => `${m.role}: ${m.text}`).join("\n");
  try {
    const summary = await groqChat(c,
      "You maintain long-term memory notes. Reply with notes only.",
      [{ role: "user", text: prompt }], null, false);
    if (summary.trim()) {
      mem.summary = summary.trim();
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
  const history = buildContext(mem, req.history, message, c.contextBudget);
  const block = memoryBlock(mem);
  const system = BEHAVIOUR_PROMPT +
    (block ? `\n\nWHAT YOU REMEMBER ABOUT THIS USER\n${block}\n` : "");

  const finish = async (raw) => {
    const { reply, plan } = parseModelPlan(raw);
    addFacts(mem, plan.remember);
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
          (delta) => send({ delta }));
        const { reply, plan } = await finish(raw);
        await send({ done: true, reply, mode: plan.mode,
          actions: plan.actions, activity: "completed" });
      } catch (e) {
        await send({ error: Array.isArray(e) ? e[1] : "Something went wrong. Please try again." });
      }
      await writer.close();
    })());
    return new Response(readable, { headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache", ...CORS } });
  }

  let raw;
  try { raw = await groqChat(c, system, history, req.image, false); }
  catch (e) { return fail(e[0] || 502, e[1] || "Something went wrong. Please try again."); }
  const { reply, plan } = await finish(raw);
  return json(200, { reply, mode: plan.mode, actions: plan.actions,
    activity: "completed", memory: env.COREX_MEMORY ? "cloudflare-kv" : "none" });
}

async function handleTranscribe(request, env, c) {
  const user = await authenticate(request, env, c);
  if (!user) return fail(401, "Your login has expired. Please log in again and try.");
  if (!c.groqKey) return fail(500,
    "Voice analysis is not connected yet. Add GROQ_API_KEY in the Worker Settings > Variables and Secrets, then deploy again.");
  let form;
  try { form = await request.formData(); }
  catch { return fail(400, "The voice recording could not be read."); }
  const file = form.get("file");
  if (!file || typeof file === "string" || file.size === 0)
    return fail(400, "No voice recording was sent.");
  const out = new FormData();
  out.append("file", file, file.name || "voice.m4a");
  out.append("model", c.whisperModel);
  out.append("response_format", "verbose_json");
  out.append("temperature", "0");
  let res;
  try {
    res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${c.groqKey}` }, body: out });
  } catch { return fail(502, "Could not reach Groq for voice analysis. Please try again."); }
  if (!res.ok) { const [s, m] = groqError(res.status, await res.text()); return fail(s, m); }
  const data = await res.json();
  return json(200, { text: (data.text || "").trim(), language: data.language || "" });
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
      if ((url.pathname === "/api/health" || url.pathname === "/healthz"))
        return json(200, { ok: true, service: "CoreX AI backend",
          platform: "cloudflare-workers", aiProvider: "groq", model: c.model,
          visionModel: c.visionModel, whisperModel: c.whisperModel,
          keyConfigured: !!c.groqKey,
          memory: env.COREX_MEMORY ? "unlimited (Cloudflare KV)" : "KV binding missing",
          tokenCap: "none in backend (model limit applies)",
          authRequired: c.requireAuth, firebaseProject: c.firebaseProject });
      if (url.pathname === "/api/chat" && request.method === "POST")
        return handleChat(request, env, ctx, c);
      if (url.pathname === "/api/transcribe" && request.method === "POST")
        return handleTranscribe(request, env, c);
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
