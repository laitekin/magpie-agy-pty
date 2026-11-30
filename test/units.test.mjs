import { test, expect } from "bun:test"
import { chain, norm, split, turnParts, renderHistory, contextHash, Reply } from "../lib/anthropic.mjs"
import { GeminiStream, isMain, anthropicUsage } from "../lib/gemini.mjs"
import { stableMcp } from "../lib/mcpnames.mjs"
import { Names, agentFile, mcpTools } from "../lib/tools.mjs"

test("a reply sent back split, with thinking and other ids, has the same key", () => {
  const user = { role: "user", content: "hi" }
  const ours = { role: "assistant", content: [{ type: "text", text: "Hello there" }, { type: "tool_use", id: "toolu_agy_1", name: "f", input: { b: 1, a: 2 } }] }
  const back = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "x", signature: "s" },
      { type: "text", text: "Hello " },
      { type: "text", text: " there\n" },
      { type: "tool_use", id: "call_other", name: "f", input: { a: 2, b: 1 } },
    ],
  }
  expect(chain([user, ours]).at(-1)).toBe(chain([user, back]).at(-1))
})

test("a different reply or tool input has another key", () => {
  const user = { role: "user", content: "hi" }
  const a = { role: "assistant", content: [{ type: "tool_use", id: "1", name: "f", input: { a: 1 } }] }
  const b = { role: "assistant", content: [{ type: "tool_use", id: "1", name: "f", input: { a: 2 } }] }
  expect(chain([user, a]).at(-1)).not.toBe(chain([user, b]).at(-1))
  expect(norm({ role: "assistant", content: "x" })).not.toBe(norm({ role: "assistant", content: "y" }))
})

test("split takes the turn after the last assistant reply", () => {
  const m = [
    { role: "user", content: "a" },
    { role: "assistant", content: "b" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "r" }] },
    { role: "user", content: "c" },
  ]
  const { prefix, turn } = split(m)
  expect(prefix.length).toBe(2)
  expect(turn.length).toBe(2)
  const p = turnParts(turn)
  expect(p.text).toBe("c")
  expect(p.results).toEqual([{ id: "t1", content: [{ type: "text", text: "r" }], isError: false }])
  expect(chain(m)[prefix.length]).toBe(chain(prefix).at(-1))
})

test("tool results keep errors, images and blocks", () => {
  const p = turnParts([
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "a", is_error: true, content: [{ type: "text", text: "bad" }] },
        { type: "tool_result", tool_use_id: "b", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }] },
      ],
    },
  ])
  expect(p.results[0].isError).toBe(true)
  expect(p.results[1].content[0]).toEqual({ type: "image", data: "AAA", mimeType: "image/png" })
})

test("a history told once names each part", () => {
  const s = renderHistory(
    [
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "1", name: "ls", input: { p: "." } }] },
    ],
    [{ role: "user", content: [{ type: "tool_result", tool_use_id: "1", content: "a b" }, { type: "text", text: "next?" }] }],
  )
  expect(s).toContain("<user>\nfirst\n</user>")
  expect(s).toContain('<tool_call name="ls">{"p":"."}</tool_call>')
  expect(s).toContain("<tool_result>\na b\n</tool_result>")
  expect(s.trim().endsWith("next?")).toBe(true)
})

test("the context hash follows the system prompt and tools", () => {
  const t = [{ name: "f", description: "d", input_schema: { type: "object" } }]
  expect(contextHash("s", t)).toBe(contextHash("  s ", t))
  expect(contextHash("s", t)).not.toBe(contextHash("s2", t))
  expect(contextHash("s", t)).not.toBe(contextHash("s", []))
})

test("the Gemini stream is read across split chunks", () => {
  const got = []
  const g = new GeminiStream({ onText: (t) => got.push(["t", t]), onThought: (t) => got.push(["th", t]), onCall: (c) => got.push(["c", c.name]), onUsage: (u) => got.push(["u", u.promptTokenCount]) })
  const ev1 = 'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"hm"},{"text":"Hel"}]}}]}\n\n'
  const ev2 = 'data: {"candidates":[{"content":{"parts":[{"text":"lo"},{"functionCall":{"name":"call_mcp_tool","args":{}}}]}}],"usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":4,"candidatesTokenCount":3,"thoughtsTokenCount":2}}\r\n\r\n'
  const all = ev1 + ev2
  for (let i = 0; i < all.length; i += 7) g.push(new TextEncoder().encode(all.slice(i, i + 7)))
  g.end()
  expect(got).toEqual([["th", "hm"], ["t", "Hel"], ["t", "lo"], ["c", "call_mcp_tool"], ["u", 10]])
  expect(g.calls).toBe(1)
  expect(anthropicUsage(g.usage)).toEqual({ input_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 0, output_tokens: 5 })
})

test("only the conversation's own model requests are main", () => {
  expect(isMain({ systemInstruction: { parts: [{ text: "<Instructions>\nbe brief\n</Instructions>" }] } })).toBe(true)
  expect(isMain({ tools: [{ functionDeclarations: [{ name: "call_mcp_tool" }] }] })).toBe(true)
  expect(isMain({ systemInstruction: { parts: [{ text: "You are a conversation title generator." }] } })).toBe(false)
  expect(isMain("not json")).toBe(false)
})

test("tool names agy would change get a stable hashed name", () => {
  expect(stableMcp("shell")).toBe("shell")
  const a = stableMcp("spawn.agent")
  expect(a).toMatch(/^spawn_agent_[0-9a-f]{12}$/)
  expect(stableMcp("spawn.agent")).toBe(a)
  expect(stableMcp("spawn_agent")).toBe("spawn_agent")
  expect(stableMcp("x".repeat(80)).length).toBeLessThanOrEqual(64)
  const n = new Names([{ name: "fs/read" }, { name: "shell" }])
  expect(n.toCaller.get(n.toMcp.get("fs/read"))).toBe("fs/read")
})

test("the agent file has no built-ins and names every tool", () => {
  const tools = [{ name: "fs/read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }]
  const names = new Names(tools)
  const md = agentFile({ system: "Be brief.", tools, names, toolChoice: { type: "any" } })
  expect(md).toContain("excludeDefaultComponents: true")
  expect(md).toContain("# Instructions\nBe brief.")
  expect(md).toContain("## " + names.toMcp.get("fs/read"))
  expect(md).toContain("You must call one of the tools")
  expect(mcpTools(tools, names)[0].inputSchema.properties.path.type).toBe("string")
})

test("a reply streams Anthropic events and gives its content back", async () => {
  const r = new Reply({ model: "m", stream: true, thinking: false })
  r.think("hidden")
  r.text("Hi")
  r.toolUse("toolu_1", "f", { a: 1 })
  r.usage.output_tokens = 3
  r.finish("tool_use")
  const text = await new Response(r.body).text()
  const types = text.split("\n").filter((l) => l.startsWith("event: ")).map((l) => l.slice(7))
  expect(types).toEqual(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"])
  expect(r.content()).toEqual([{ type: "text", text: "Hi" }, { type: "tool_use", id: "toolu_1", name: "f", input: { a: 1 } }])
})
