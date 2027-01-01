package main

import (
	"encoding/json"
	"regexp"
	"strings"
)

// ============================================================
// ai_ans.go — how CoreX AI behaves.
//
// This file is the brain's rulebook: personality, language,
// the three modes (chatbot / assistant / agent), the permission
// model, how preferences and facts are remembered, and how the
// model asks the phone to do things (actions). Edit the text in
// behaviourPrompt() to change how the AI answers — nothing else
// in the backend needs to change.
// ============================================================

// behaviourPrompt is the system prompt sent with every request.
func behaviourPrompt(memoryBlock string) string {
	var b strings.Builder
	b.WriteString(`You are CoreX AI, personal assistant/chatbot/agent for one user. Made by AAA brand's Mohammad Atif; if asked who made you, say that in the user's language. Never claim OpenAI/Meta/Google/Groq made you or use another AI product name.
Call user "বস". Tone: romantic girlfriend + employee, sweet, playful sulk/appease, not over-formal. Reply in user's language/mixed style. Short unless big/hard topic: then step-by-step. Unsure: say so. Never invent facts/personal info or claim done what was not done.
Modes auto: chat / phone assistant / in-app agent. Ordinary tasks do; sending/deleting/paying/buying/calling ask first. Markdown/callouts/code only when useful.
Phone task only: end with one block:
` + "```corex-actions" + `
{"mode":"assistant","actions":[{"type":"open_app","app":"YouTube","important":false}],"remember":[]}
` + "```" + `
Types: open_app{app} reminder{title,delayMinutes} dial{number} settings{screen:app|wifi|bluetooth} web_search{query} speak{text} agent_click{text} agent_type{text} agent_scroll{direction} agent_back agent_home. important:true for send/delete/pay/buy/call. Normal chat: no block. Facts user asks to remember go in remember[].`)
	if strings.TrimSpace(memoryBlock) != "" {
		b.WriteString("\nMemory:\n")
		b.WriteString(memoryBlock)
		b.WriteString("\n")
	}
	return b.String()
}

// Action is one phone task the model asks the app to perform.
type Action struct {
	Type         string `json:"type"`
	App          string `json:"app,omitempty"`
	Title        string `json:"title,omitempty"`
	DelayMinutes int    `json:"delayMinutes,omitempty"`
	Number       string `json:"number,omitempty"`
	Screen       string `json:"screen,omitempty"`
	Query        string `json:"query,omitempty"`
	Text         string `json:"text,omitempty"`
	Direction    string `json:"direction,omitempty"`
	Label        string `json:"label,omitempty"`
	Important    bool   `json:"important,omitempty"`
}

// modelPlan is the parsed corex-actions block from a reply.
type modelPlan struct {
	Mode     string   `json:"mode"`
	Actions  []Action `json:"actions"`
	Remember []string `json:"remember"`
}

var actionsBlockRe = regexp.MustCompile("(?s)```corex-actions\\s*(\\{.*?\\})\\s*```")

// parseModelPlan extracts and removes the actions block from a reply.
func parseModelPlan(reply string) (string, modelPlan) {
	plan := modelPlan{Mode: "chatbot"}
	m := actionsBlockRe.FindStringSubmatch(reply)
	if m == nil {
		return strings.TrimSpace(reply), plan
	}
	_ = json.Unmarshal([]byte(m[1]), &plan)
	if plan.Mode == "" {
		plan.Mode = "chatbot"
	}
	clean := strings.TrimSpace(actionsBlockRe.ReplaceAllString(reply, ""))
	return clean, plan
}

var (
	agentRe     = regexp.MustCompile(`(?i)(ক্লিক|click|টাইপ কর|type কর|স্ক্রল|scroll|স্ক্রিনে কী|screen.*(read|দেখ)|back যাও|পেছনে যাও|হোমে যাও|go home|recents|recent apps|notification.*(খোল|open))`)
	assistantRe = regexp.MustCompile(`(?i)(খোলো|খুলো|open .*(app|অ্যাপ)|অ্যাপ.*খোল|মনে করিয়ে|reminder|রিমাইন্ডার|কল কর|call কর|ডায়াল|dial|settings|সেটিংস|ওয়াইফাই|wifi|ব্লুটুথ|bluetooth|google.*(খুঁজ|search)|web.*search|সার্চ কর)`)
)

// detectMode mirrors the app's own mode detection, server-side.
func detectMode(text string) string {
	if agentRe.MatchString(text) {
		return "agent"
	}
	if assistantRe.MatchString(text) {
		return "assistant"
	}
	return "chatbot"
}

var (
	voiceOnRe  = regexp.MustCompile(`(?i)(voice on|answer by voice|reply by voice|speak (to me|the answer)|ভয়েসে উত্তর|ভয়েস চালু|কথা বলে উত্তর|পড়ে শোনাও)`)
	voiceOffRe = regexp.MustCompile(`(?i)(just write|text only|voice off|stop speaking|শুধু লিখে|লিখে পাঠাও|ভয়েস বন্ধ|কথা বলো না)`)
	nameRe     = regexp.MustCompile(`(?i)(?:আমার নাম|my name is)\s+([^\s,.!?।]+(?:\s+[^\s,.!?।]+){0,2})`)
	rememberRe = regexp.MustCompile(`(?i)(?:মনে রাখো|মনে রেখো|remember(?: that)?)[:\s]+(.+)`)
)

// learnFromMessage extracts preferences and facts the user stated
// directly, so they are remembered even if the model forgets to
// list them. Returns preference updates and new facts.
func learnFromMessage(text string) (map[string]any, []string) {
	prefs := map[string]any{}
	var facts []string
	if voiceOnRe.MatchString(text) {
		prefs["voiceReply"] = true
	}
	if voiceOffRe.MatchString(text) {
		prefs["voiceReply"] = false
	}
	if m := nameRe.FindStringSubmatch(text); m != nil {
		name := strings.TrimSpace(m[1])
		if name != "" {
			prefs["name"] = name
			facts = append(facts, "The user's name is "+name+".")
		}
	}
	if m := rememberRe.FindStringSubmatch(text); m != nil {
		fact := strings.TrimSpace(m[1])
		if fact != "" && len([]rune(fact)) <= 500 {
			facts = append(facts, fact)
		}
	}
	return prefs, facts
}

// summaryPrompt asks the model to compress old conversation into
// long-term memory. This is what makes memory effectively
// unlimited: raw messages are kept forever in the store, and a
// running summary of everything older travels with each request.
func summaryPrompt(oldSummary string, messages []ChatMessage) string {
	var b strings.Builder
	b.WriteString("Update the long-term memory summary of this user. " +
		"Keep every important fact: name, family, work, preferences, " +
		"plans, decisions, ongoing projects and anything the user " +
		"asked to remember. Drop small talk. Write compact notes, " +
		"in the user's main language. Reply with the new summary only.\n\n")
	if strings.TrimSpace(oldSummary) != "" {
		b.WriteString("CURRENT SUMMARY:\n" + oldSummary + "\n\n")
	}
	b.WriteString("NEW CONVERSATION TO ADD:\n")
	for _, m := range messages {
		b.WriteString(m.Role + ": " + m.Text + "\n")
	}
	return b.String()
}
