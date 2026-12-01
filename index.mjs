// magpie-agy-pty: Gemini and Antigravity models for any agent magpie serves,
// answered by the official agy CLI in its interactive mode. agy signs in
// and makes every model request itself; the plugin types each turn into it
// through a real pseudo terminal, streams the reply as agy receives it,
// and hands the caller's tools to agy over MCP, each call answered by the
// caller. See README.md.

import fs from "node:fs"
import { createHash } from "node:crypto"
import { Bridge } from "./lib/bridge.mjs"
import { errorResponse } from "./lib/anthropic.mjs"
import { signIn, accountHomeExists } from "./lib/accounts.mjs"
import { listModels } from "./lib/models.mjs"
import { PROVIDER, DEFAULT_MODELS } from "./lib/config.mjs"

const API = "http://agy-pty.invalid/v1"

// the provider's picture: Antigravity's logo (the copy magpie ships), as
// a data URI, which magpie takes without fetching anything
const ICON = (() => {
  try {
    return "data:image/svg+xml;base64," + fs.readFileSync(new URL("./assets/antigravity.svg", import.meta.url)).toString("base64")
  } catch {
    return ""
  }
})()

let bridge
const theBridge = () => (bridge ??= new Bridge())

const entry = ([id, name]) => ({
  id,
  name,
  reasoning: true,
  tool_call: true,
  attachment: false,
  modalities: { input: ["text"], output: ["text"] },
  limit: { context: 1_048_576, output: 65_536 },
  cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
})

const model = ([id, name]) => ({
  id,
  providerID: PROVIDER,
  name,
  api: { id, url: API, npm: "@ai-sdk/anthropic" },
  status: "active",
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 1_048_576, output: 65_536 },
  options: {},
  headers: {},
  capabilities: {
    temperature: true,
    reasoning: true,
    attachment: false,
    toolcall: true,
    input: { text: true, image: false, audio: false, video: false, pdf: false },
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    interleaved: false,
  },
  release_date: "",
})

// accountOf is a saved sign-in as the bridge runs it
export function accountOf(auth) {
  if (auth?.type !== "api") return null
  const md = auth.metadata ?? {}
  // a Google sign-in is kept as a key naming its HOME (accounts.mjs)
  if (md.google) return { mode: "google", home: String(md.google), proxy: String(md.proxy ?? "").trim() }
  return { mode: "api", key: auth.key, baseUrl: String(md.baseUrl ?? "").trim(), proxy: String(md.proxy ?? "").trim() }
}

// ownerOf names an account apart from every other: two of its
// conversations may share nothing but the account
const ownerOf = (a) => createHash("sha256").update([a.mode, a.key ?? "", a.baseUrl ?? "", a.home ?? ""].join("\0")).digest("hex").slice(0, 16)

// readEnvFile is GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL from a file of
// KEY=value lines (the sub2api.env an agy wrapper reads)
function readEnvFile(file) {
  const p = String(file ?? "").trim().replace(/^~(?=\/)/, process.env.HOME ?? "~")
  const out = {}
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, "")
  }
  return out
}

export async function AgyPtyPlugin() {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: "Antigravity (agy)",
        npm: "@ai-sdk/anthropic",
        api: API,
        ...was,
        models: { ...Object.fromEntries(DEFAULT_MODELS.map((m) => [m[0], entry(m)])), ...(was.models ?? {}) },
      }
    },
    provider: {
      id: PROVIDER,
      // the models agy lists for the account (agy models), else the list
      // it had
      async models(provider, { auth } = {}) {
        const a = accountOf(auth)
        if (!a) return provider.models
        const ms = await listModels(a).catch(() => null)
        if (!ms?.length) return provider.models
        return Object.fromEntries(ms.map((m) => [m[0], model(m)]))
      },
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      // a run holds an agy process; magpie's queue keeps an account's
      // requests within what the bridge runs at once
      maxConcurrency: 4,
      methods: [
        {
          type: "api",
          label: "Gemini API key (agy)",
          placeholder: "GEMINI_API_KEY",
          prompts: [
            { type: "text", key: "baseUrl", message: "Gemini API base URL (GOOGLE_GEMINI_BASE_URL); leave empty for Google's", placeholder: "https://generativelanguage.googleapis.com" },
            { type: "text", key: "proxy", message: "HTTP proxy for agy and its requests; leave empty for none", placeholder: "http://127.0.0.1:7897" },
          ],
        },
        {
          type: "api",
          label: "agy env file (GEMINI_API_KEY, GOOGLE_GEMINI_BASE_URL)",
          prompts: [
            { type: "text", key: "envFile", message: "Path of the env file", placeholder: "~/.gemini/antigravity-cli/sub2api.env" },
            { type: "text", key: "proxy", message: "HTTP proxy for agy and its requests; leave empty for none", placeholder: "http://127.0.0.1:7897" },
          ],
          async authorize(inputs = {}) {
            try {
              const e = readEnvFile(inputs.envFile)
              if (!e.GEMINI_API_KEY) return { type: "failed", error: "the file has no GEMINI_API_KEY" }
              return { type: "success", key: e.GEMINI_API_KEY, metadata: { baseUrl: e.GOOGLE_GEMINI_BASE_URL ?? "", proxy: inputs.proxy ?? "" } }
            } catch (err) {
              return { type: "failed", error: `can't read ${inputs.envFile}: ${err.message}` }
            }
          },
        },
        {
          // agy's own Google sign-in (agy acp --login) in a HOME of the
          // account's: magpie opens its link and takes the page's code
          type: "oauth",
          label: "Google account (agy sign-in)",
          prompts: [
            { type: "text", key: "proxy", message: "HTTP proxy for this account's agy (its region decides whether Antigravity serves it); leave empty for none", placeholder: "http://127.0.0.1:7897" },
          ],
          authorize: (inputs, opts) => signIn(inputs, opts),
        },
      ],
      async loader(getAuth) {
        return {
          baseURL: API,
          apiKey: "agy",
          async fetch(input, init) {
            const url = new URL(input instanceof Request ? input.url : String(input))
            const a = accountOf(await getAuth())
            if (!a) return errorResponse(401, "this account has no agy sign-in", "authentication_error")
            if (a.mode === "google" && !accountHomeExists(a.home)) return errorResponse(401, "this Google account's agy sign-in is gone (no token in its HOME); sign in again", "authentication_error")
            if (url.pathname.endsWith("/messages/count_tokens")) {
              const text = input instanceof Request ? await input.text() : String(init?.body ?? "")
              return Response.json({ input_tokens: Math.ceil(text.length / 4) })
            }
            if (!url.pathname.endsWith("/messages")) return errorResponse(404, `magpie-agy-pty serves /v1/messages, not ${url.pathname}`, "not_found_error")
            const raw = input instanceof Request ? await input.text() : typeof init?.body === "string" ? init.body : await new Response(init?.body).text()
            let body
            try {
              body = JSON.parse(raw)
            } catch {
              return errorResponse(400, "the body isn't JSON", "invalid_request_error")
            }
            const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
            return theBridge().handle(body, a, ownerOf(a), signal)
          },
        }
      },
    },
  }
}
