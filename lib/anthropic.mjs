// The Anthropic Messages side: what a request holds, how a conversation is
// known again across requests, and the reply written as Anthropic streams it.

import { createHash, randomBytes } from "node:crypto"

export function systemText(system) {
  if (!system) return ""
  if (typeof system === "string") return system
  if (Array.isArray(system)) return system.map((b) => (b?.type === "text" ? b.text : "")).filter(Boolean).join("\n\n")
  return ""
}

export function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return Array.isArray(content) ? content : []
}

// stable is JSON with keys in order, so the same input hashes the same
export function stable(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]"
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}"
}

const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim()

// norm is a message as the bridge compares it: a client sends back the
// reply it was given, but may split or join its text blocks, drop the
// thinking, or rename the tool calls' ids (magpie's translation to another
// API), so text is joined and squashed, thinking dropped, and tool calls
// known by name and input, their results by order
export function norm(msg) {
  const parts = []
  let text = ""
  for (const b of blocksOf(msg?.content)) {
    if (b?.type === "text") text += b.text ?? ""
    else if (b?.type === "tool_use") parts.push("u:" + b.name + ":" + stable(b.input ?? {}))
    else if (b?.type === "tool_result") parts.push("r")
    else if (b?.type === "image") parts.push("i")
  }
  return stable({ role: msg?.role, text: squash(text), parts })
}

const sha = (s) => createHash("sha256").update(s).digest("hex")

// chain is the key of each prefix of messages: chain[i] names messages[0..i)
export function chain(messages) {
  const out = [sha("agy-pty/v1")]
  for (const m of messages) out.push(sha(out[out.length - 1] + "\n" + norm(m)))
  return out
}

export function contextHash(system, tools) {
  return sha(stable({ system: squash(system), tools: (tools ?? []).map((t) => [t.name, t.description ?? "", t.input_schema ?? {}]) }))
}

// split is the request's conversation: the messages up to and with its
// last assistant reply (what a run may already hold), and those after it,
// the client's turn
export function split(messages) {
  let last = -1
  messages.forEach((m, i) => {
    if (m?.role === "assistant") last = i
  })
  return { prefix: messages.slice(0, last + 1), turn: messages.slice(last + 1) }
}

// turnParts is what the client's turn holds: its words, the results of the
// tool calls it was given, and what it attached
export function turnParts(turn) {
  const texts = []
  const results = []
  let images = 0
  for (const m of turn) {
    for (const b of blocksOf(m.content)) {
      if (b?.type === "text" && b.text?.trim()) texts.push(b.text)
      else if (b?.type === "tool_result") results.push({ id: b.tool_use_id, content: resultContent(b.content), isError: b.is_error === true })
      else if (b?.type === "image") images++
    }
  }
  return { text: texts.join("\n\n"), results, images }
}

// resultContent is a tool result as MCP content
export function resultContent(c) {
  if (typeof c === "string") return [{ type: "text", text: c }]
  if (!Array.isArray(c)) return [{ type: "text", text: c == null ? "" : stable(c) }]
  const out = []
  for (const b of c) {
    if (b?.type === "text") out.push({ type: "text", text: b.text ?? "" })
    else if (b?.type === "image" && b.source?.type === "base64") out.push({ type: "image", data: b.source.data, mimeType: b.source.media_type })
    else out.push({ type: "text", text: stable(b) })
  }
  return out.length ? out : [{ type: "text", text: "" }]
}

const resultText = (content) => content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")

// renderHistory is a conversation a run never had, told once in its first
// message: a client that comes with history the bridge has no session of
// (another provider had the earlier turns, or the session is gone)
export function renderHistory(prefix, turn) {
  const lines = ["<conversation_so_far>", "The conversation below happened before this session. Treat it as your own earlier turns; don't repeat it."]
  for (const m of prefix) {
    for (const b of blocksOf(m.content)) {
      if (b?.type === "text" && b.text?.trim()) lines.push(`<${m.role}>\n${b.text}\n</${m.role}>`)
      else if (b?.type === "tool_use") lines.push(`<tool_call name="${b.name}">${stable(b.input ?? {})}</tool_call>`)
      else if (b?.type === "tool_result") lines.push(`<tool_result>\n${resultText(resultContent(b.content))}\n</tool_result>`)
    }
  }
  lines.push("</conversation_so_far>")
  const { text, results } = turnParts(turn)
  for (const r of results) lines.push(`<tool_result>\n${resultText(r.content)}\n</tool_result>`)
  if (text) lines.push("", text)
  else lines.push("", "Continue from where the conversation left off.")
  return lines.join("\n")
}

export const toolUseId = () => "toolu_agy_" + randomBytes(12).toString("hex")
const msgId = () => "msg_agy_" + randomBytes(12).toString("hex")

// Reply writes one Anthropic message: streamed as server-sent events, or
// gathered and given whole for a request that doesn't stream
export class Reply {
  constructor({ model, stream, thinking }) {
    this.model = model
    this.stream = stream
    this.thinking = thinking // the request asked for thinking blocks
    this.id = msgId()
    this.blocks = [] // what was said, for the whole reply and the key
    this.open = null // {index, type}
    this.usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    this.closed = false
    this.said = false // anything reached the client
    const self = this
    if (stream) {
      this.body = new ReadableStream({
        start(c) {
          self.ctl = c
        },
        cancel() {
          self.closed = true
          self.onCancel?.()
        },
      })
      this.event("message_start", {
        type: "message_start",
        message: { id: this.id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...this.usage } },
      })
      this.pinger = setInterval(() => this.event("ping", { type: "ping" }), 15_000)
    }
  }

  event(name, data) {
    if (!this.stream || this.closed) return
    try {
      this.ctl.enqueue(new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`))
    } catch {
      this.closed = true
    }
  }

  close() {
    if (this.open) {
      this.event("content_block_stop", { type: "content_block_stop", index: this.open.index })
      this.open = null
    }
  }

  begin(type, block) {
    this.close()
    const index = this.blocks.length
    this.blocks.push(block)
    this.open = { index, type }
    const start = type === "text" ? { type: "text", text: "" } : type === "thinking" ? { type: "thinking", thinking: "" } : { type: "tool_use", id: block.id, name: block.name, input: {} }
    this.event("content_block_start", { type: "content_block_start", index, content_block: start })
    return index
  }

  text(delta) {
    if (!delta) return
    this.said = true
    if (this.open?.type !== "text") this.begin("text", { type: "text", text: "" })
    this.blocks[this.open.index].text += delta
    this.event("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "text_delta", text: delta } })
  }

  think(delta) {
    if (!delta || !this.thinking) return
    this.said = true
    if (this.open?.type !== "thinking") this.begin("thinking", { type: "thinking", thinking: "", signature: "" })
    this.blocks[this.open.index].thinking += delta
    this.event("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "thinking_delta", thinking: delta } })
  }

  toolUse(id, name, input) {
    this.said = true
    const index = this.begin("tool_use", { type: "tool_use", id, name, input })
    this.event("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(input ?? {}) } })
    this.close()
  }

  // the reply's content as the client will send it back
  content() {
    return this.blocks.map((b) => (b.type === "thinking" ? { ...b, signature: b.signature || "agy" } : b))
  }

  finish(stopReason) {
    if (this.open?.type === "thinking") {
      this.event("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "signature_delta", signature: "agy" } })
    }
    this.close()
    clearInterval(this.pinger)
    this.stopReason = stopReason
    this.event("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { ...this.usage } })
    this.event("message_stop", { type: "message_stop" })
    if (this.stream && !this.closed) {
      this.closed = true
      try {
        this.ctl.close()
      } catch {}
    }
  }

  // fail ends the reply with an error: an error event mid-stream, which a
  // client reads as the turn failing
  fail(message, type = "api_error") {
    clearInterval(this.pinger)
    this.failed = String(message)
    this.event("error", { type: "error", error: { type, message } })
    if (this.stream && !this.closed) {
      this.closed = true
      try {
        this.ctl.close()
      } catch {}
    }
  }

  response() {
    if (this.stream) return new Response(this.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
    return Response.json({
      id: this.id,
      type: "message",
      role: "assistant",
      model: this.model,
      content: this.content(),
      stop_reason: this.stopReason ?? "end_turn",
      stop_sequence: null,
      usage: this.usage,
    })
  }
}

export function errorResponse(status, message, type = "api_error") {
  return Response.json({ type: "error", error: { type, message } }, { status })
}
