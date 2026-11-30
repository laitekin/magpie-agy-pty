// The run's MCP server, Streamable HTTP as agy 1.2.17 speaks it. tools/list
// is the caller's tools; tools/call is handed to the run, which gives it to
// the caller as a tool_use and answers once the caller's next request
// brings its result. Until then the call's reply is an event stream that
// says progress every few seconds, so agy keeps waiting.

const PROTOCOL = "2025-11-25"

export async function handleMcp(req, session) {
  if (req.method === "GET") return new Response(null, { status: 405 })
  if (req.method === "DELETE") return new Response(null, { status: 200 })
  if (req.method !== "POST") return new Response(null, { status: 405 })
  let msg
  try {
    msg = await req.json()
  } catch {
    return rpcError(null, -32700, "parse error")
  }
  const sid = { "mcp-session-id": session.mcpSession }
  if (Array.isArray(msg)) return rpcError(null, -32600, "batches are not taken")
  if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202, headers: sid })
  switch (msg.method) {
    case "initialize":
      return rpc(msg.id, {
        protocolVersion: msg.params?.protocolVersion || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "magpie", version: "0.1.0" },
      }, sid)
    case "ping":
      return rpc(msg.id, {}, sid)
    case "tools/list":
      return rpc(msg.id, { tools: session.mcpTools() }, sid)
    case "tools/call": {
      const name = msg.params?.name
      const args = msg.params?.arguments ?? {}
      const meta = msg.params?._meta ?? {}
      const progressToken = meta.progressToken
      const pending = session.toolCall(name, args, meta, req.signal)
      return streamed(msg.id, pending, progressToken, sid)
    }
    default:
      return rpcError(msg.id, -32601, `method ${msg.method} not found`, sid)
  }
}

function rpc(id, result, headers) {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers })
}

function rpcError(id, code, message, headers) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers })
}

// streamed answers a call as an event stream: progress while the caller
// works, then the result
function streamed(id, pending, progressToken, headers) {
  const enc = new TextEncoder()
  let timer
  let n = 0
  const body = new ReadableStream({
    start(c) {
      const send = (obj) => {
        try {
          c.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(obj)}\n\n`))
        } catch {}
      }
      timer = setInterval(() => {
        if (progressToken !== undefined) send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++n, message: "waiting for the caller to run the tool" } })
        else {
          try {
            c.enqueue(enc.encode(": waiting\n\n"))
          } catch {}
        }
      }, 15_000)
      pending.then(
        (r) => {
          clearInterval(timer)
          send({ jsonrpc: "2.0", id, result: { content: r.content, isError: r.isError === true } })
          try {
            c.close()
          } catch {}
        },
        (e) => {
          clearInterval(timer)
          send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true } })
          try {
            c.close()
          } catch {}
        },
      )
    },
    cancel() {
      clearInterval(timer)
    },
  })
  return new Response(body, { headers: { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache" } })
}
