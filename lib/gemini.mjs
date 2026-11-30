// What the tap reads of a streamGenerateContent reply (alt=sse): each
// `data:` line is a GenerateContentResponse. GeminiStream takes the reply
// in whatever pieces the network gives and calls back per part.

export class GeminiStream {
  constructor({ onText, onThought, onCall, onUsage }) {
    this.on = { onText, onThought, onCall, onUsage }
    this.buf = ""
    this.dec = new TextDecoder()
    this.calls = 0
    this.usage = null
  }

  push(bytes) {
    this.buf += typeof bytes === "string" ? bytes : this.dec.decode(bytes, { stream: true })
    let i
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "")
      this.buf = this.buf.slice(i + 1)
      this.line(line)
    }
  }

  end() {
    if (this.buf.trim()) this.line(this.buf)
    this.buf = ""
  }

  line(line) {
    if (!line.startsWith("data:")) return
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") return
    let ev
    try {
      ev = JSON.parse(data)
    } catch {
      return
    }
    for (const c of ev.candidates ?? []) {
      for (const p of c.content?.parts ?? []) {
        if (p.functionCall) {
          this.calls++
          this.on.onCall?.(p.functionCall)
        } else if (typeof p.text === "string" && p.text) {
          if (p.thought) this.on.onThought?.(p.text)
          else this.on.onText?.(p.text)
        }
      }
    }
    if (ev.usageMetadata) {
      this.usage = ev.usageMetadata
      this.on.onUsage?.(ev.usageMetadata)
    }
  }
}

// isMain says a model request is the conversation's own turn, not one of
// agy's side asks (a title, a summary): the turn's system instruction is
// the bridge's agent, whose first section agy sends as <Instructions>, and
// with tools it offers call_mcp_tool
export function isMain(body) {
  try {
    const b = typeof body === "string" ? JSON.parse(body) : body
    const sys = (b?.systemInstruction?.parts ?? []).map((p) => p.text ?? "").join("")
    if (/^\s*<Instructions>/.test(sys)) return true
    return (b?.tools ?? []).some((t) => (t.functionDeclarations ?? []).some((f) => f.name === "call_mcp_tool"))
  } catch {
    return false
  }
}

// anthropicUsage is Gemini's usage as Anthropic counts it: input without
// what was read from the cache, output with the thinking
export function anthropicUsage(u) {
  if (!u) return null
  const cached = u.cachedContentTokenCount ?? 0
  return {
    input_tokens: Math.max(0, (u.promptTokenCount ?? 0) - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
  }
}
