// One loopback server for every run in this host: agy's model requests
// (the tap), its MCP server and its hooks, each under the run's own token,
// which only that run's HOME names.
//
//   /tap/<token>/v1beta/...   agy's Gemini API base (GOOGLE_GEMINI_BASE_URL)
//   /mcp/<token>              the caller's tools (Streamable HTTP MCP)
//   /hook/<token>/<event>     agy's PreToolUse and Stop hooks

import { randomBytes } from "node:crypto"
import { GeminiStream, isMain } from "./gemini.mjs"

const runs = new Map()
let server

function ensure() {
  if (server) return server
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // a tool call is held until the caller answers it
    async fetch(req) {
      const u = new URL(req.url)
      const [, kind, token, ...rest] = u.pathname.split("/")
      const run = runs.get(token)
      if (!run) return new Response("unknown run", { status: 404 })
      try {
        if (kind === "tap") return await tap(req, run, "/" + rest.join("/") + u.search)
        if (kind === "mcp") return await run.mcp(req)
        if (kind === "hook") return Response.json(await run.hook(rest[0], await req.json().catch(() => ({}))))
      } catch (e) {
        run.log?.(`server ${kind}: ${e?.stack ?? e}`)
        return new Response(String(e?.message ?? e), { status: 500 })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return server
}

// register gives a run its token and the addresses its HOME names
export function register(run) {
  const s = ensure()
  const token = randomBytes(16).toString("hex")
  runs.set(token, run)
  const base = `http://127.0.0.1:${s.port}`
  return {
    token,
    tapBase: `${base}/tap/${token}`,
    mcpUrl: `${base}/mcp/${token}`,
    hookUrl: `${base}/hook/${token}`,
    drop: () => runs.delete(token),
  }
}

const HOP = ["host", "connection", "content-length", "accept-encoding", "transfer-encoding", "keep-alive", "proxy-connection"]

// tap sends agy's request on to the account's API as agy made it, and
// copies the conversation's own streamed replies to the run as they come.
// The request, its key and what it asks are agy's; the tap only reads a
// copy of the reply.
async function tap(req, run, path) {
  const up = run.upstream()
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer()
  const headers = new Headers(req.headers)
  for (const h of HOP) headers.delete(h)
  const main = body && /:streamGenerateContent/.test(path) && isMain(new TextDecoder().decode(body))
  const sink = main ? run.modelStart() : null
  let res
  try {
    res = await fetch(up.base + path, { method: req.method, headers, body, proxy: up.proxy || undefined, signal: req.signal })
  } catch (e) {
    sink?.fail(0, String(e?.message ?? e))
    return new Response(JSON.stringify({ error: { code: 502, message: `magpie-agy-pty: ${e?.message ?? e}`, status: "UNAVAILABLE" } }), {
      status: 502,
      headers: { "content-type": "application/json" },
    })
  }
  const out = new Headers(res.headers)
  for (const h of ["content-encoding", "content-length", "transfer-encoding", "connection"]) out.delete(h)
  if (!sink || !res.ok || !res.body) {
    if (sink) {
      const text = await res.text()
      sink.fail(res.status, text)
      return new Response(text, { status: res.status, headers: out })
    }
    return new Response(res.body, { status: res.status, headers: out })
  }
  const parse = new GeminiStream({ onText: (t) => sink.text(t), onThought: (t) => sink.thought(t), onCall: (c) => sink.call(c), onUsage: (u) => sink.usage(u) })
  const [toAgy, toTap] = res.body.tee()
  ;(async () => {
    const r = toTap.getReader()
    try {
      for (;;) {
        const { done, value } = await r.read()
        if (done) break
        parse.push(value)
      }
      parse.end()
      sink.end()
    } catch (e) {
      sink.fail(0, String(e?.message ?? e))
    }
  })()
  return new Response(toAgy, { status: res.status, headers: out })
}
