// Run is one agy process holding one conversation, as magpie's Claude
// bridge holds a Claude Code run: a turn is typed into it, its reply is
// streamed back as the tap sees the model write it, a tool call it makes
// on the magpie MCP server becomes the reply's tool_use and waits there,
// and the caller's next request, bringing the result, answers that call
// in the same process. Between turns it waits, and is let go after a
// while; the conversation stays in its HOME and a later run resumes it.

import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { AgyProcess } from "./pty.mjs"
import { register } from "./server.mjs"
import { handleMcp } from "./mcp.mjs"
import { prepare, keepEncoder, transcriptOf } from "./home.mjs"
import { Names, mcpTools, agentFile } from "./tools.mjs"
import { Transcript, stepUsage } from "./transcript.mjs"
import { anthropicUsage } from "./gemini.mjs"
import { giveToken, takeToken, refusalOnScreen } from "./accounts.mjs"
import { ScreenStream, reconcile } from "./screen.mjs"
import { toolUseId } from "./anthropic.mjs"
import { AGY_BIN, START_MS, IDLE_MS, TOOL_WAIT_MS, STALL_MS, UPSTREAM_FAIL_MS, MCP_SERVER, SCREEN, NO_TAP, debug } from "./config.mjs"

const READY = /\? for shortcuts/
const BUSY = /esc to (cancel|interrupt)/
const TRUST = /trust this folder/
const COLORS = /Choose your color scheme/
const TERMS = /Terms of Service & Data Use/
const ELIGIBILITY = /Eligibility check failed/i
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class Run {
  constructor(bridge, o) {
    this.bridge = bridge
    this.owner = o.owner
    this.account = o.account // {mode: "api"|"google", key, baseUrl, proxy, home}
    this.id = o.id // the conversation's HOME
    this.conv = o.conv ?? null // agy's conversation id, once known
    this.model = o.model
    this.ctx = o.ctx
    this.system = o.system
    this.tools = o.tools
    this.toolChoice = o.toolChoice
    this.names = new Names(o.tools)
    this.state = "starting"
    this.reply = null
    this.pending = [] // tool calls agy waits on: {id, mcp, name, input, resolve, emitted}
    this.streams = 0 // model replies the tap is reading
    this.expectCalls = 0 // tool calls the model's last reply made
    this.mcpSession = randomBytes(8).toString("hex")
    this.lastActive = Date.now()
    this.usedAt = Date.now()
  }

  log(s) {
    if (debug) console.error(`[agy-pty ${this.id.slice(0, 8)}] ${s}`)
    if (debug && this.paths) fs.appendFileSync(path.join(this.paths.root, "bridge.log"), `${new Date().toISOString()} ${s}\n`)
  }

  get alive() {
    return this.state !== "dead"
  }

  upstream() {
    return { base: (this.account.baseUrl || "https://generativelanguage.googleapis.com").replace(/\/+$/, ""), proxy: this.account.proxy }
  }

  async start() {
    this.reg = register(this)
    const agent = agentFile({ system: this.system, tools: this.tools, names: this.names, toolChoice: this.toolChoice })
    this.paths = prepare({
      id: this.id,
      mode: this.account.mode,
      model: this.model,
      toolNames: [...this.names.toCaller.keys()],
      agent,
      endpoint: this.reg.mcpUrl,
      hookUrl: this.reg.hookUrl,
    })
    const env = { ...process.env }
    for (const k of Object.keys(env)) if (/^(GEMINI_|GOOGLE_|ANTIGRAVITY_|CLAUDE|ANTHROPIC_)/.test(k)) delete env[k]
    // agy's updater would replace the user's agy behind the runs (it starts
    // detached and outlives them): updating stays the user's
    Object.assign(env, { HOME: this.paths.home, TERM: "xterm-256color", COLORTERM: "truecolor", AGY_CLI_HIDE_LOGO: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "1" })
    if (this.account.mode === "api") {
      env.GEMINI_API_KEY = this.account.key
      env.GOOGLE_GEMINI_BASE_URL = this.reg.tapBase
    } else {
      // a Google account: its sign-in is a token file agy reads in HOME
      // (it does, not the keyring, when it runs over SSH); this
      // conversation gets a copy, and a renewed one goes back (died)
      env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0"
      try {
        this.tokenGiven = giveToken(this.account.home, this.paths.home)
      } catch (e) {
        const err = new Error(`this Google account's sign-in can't be read (${e.code ?? e.message}); sign in again`)
        err.status = 401
        throw err
      }
    }
    const noProxy = ["localhost", "127.0.0.1", "::1", process.env.NO_PROXY, process.env.no_proxy].filter(Boolean).join(",")
    env.NO_PROXY = env.no_proxy = noProxy
    if (this.account.proxy) for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) env[k] = this.account.proxy
    const args = ["--model", this.model, "--agent", "magpie"]
    if (this.conv) args.push("--conversation", this.conv)
    this.proc = new AgyProcess({ bin: AGY_BIN, args, cwd: this.paths.work, env, log: path.join(this.paths.root, "screen.log") }).start()
    this.log(`started pid ${this.proc.pid} ${args.join(" ")}`)
    this.proc.exited.then((code) => this.died(code))
    await this.ready(START_MS)
    keepEncoder(this.paths.cli)
    this.state = "idle"
    this.watchdog = setInterval(() => this.watch(), 2_000)
  }

  // ready answers agy's questions until it waits for input
  async ready(ms) {
    const end = Date.now() + ms
    for (;;) {
      const left = end - Date.now()
      if (left <= 0) throw new Error("agy didn't get ready in time:\n" + this.proc.screen().trim().slice(-1200))
      const i = await this.proc.waitFor([TRUST, COLORS, TERMS, READY, ELIGIBILITY], left)
      if (i === -1) throw new Error(`agy exited (${this.proc.code}) before it was ready:\n` + this.proc.screen().trim().slice(-1500))
      if (i === 4) {
        const r = refusalOnScreen(this.proc.screen())
        const err = new Error(r?.message ?? "agy: the account's eligibility check failed")
        err.status = r?.status ?? 403
        throw err
      }
      if (i === 0) {
        this.proc.enter() // "Yes, I trust this folder" is first
        await this.proc.waitFor([/^(?![\s\S]*trust this folder)/], 10_000).catch(() => {})
      } else if (i === 1) {
        this.proc.enter()
        await sleep(1000)
      } else if (i === 2) {
        await this.passTerms()
      } else if (!BUSY.test(this.proc.screen())) {
        return
      } else await sleep(200)
    }
  }

  // passTerms leaves the box that shares Interactions data with Google
  // unticked and presses Done
  async passTerms() {
    if (/\[x\]\s*Yes, I agree/.test(this.proc.screen())) {
      this.proc.enter()
      await this.proc.waitFor([/\[ \]\s*Yes, I agree/], 5000).catch(() => {})
    }
    this.proc.write("\x1b[B")
    await sleep(400)
    this.proc.write("\x1b[C")
    await this.proc.waitFor([/>\s*Done/], 5000).catch(() => {})
    this.proc.enter()
    await sleep(1500)
  }

  // ---- a turn -----------------------------------------------------------

  // turn types the caller's words and streams the reply into reply
  async turn(text, reply) {
    this.begin(reply)
    if (!READY.test(this.proc.screen()) || BUSY.test(this.proc.screen())) await this.ready(30_000)
    this.followTranscript()
    this.readScreen()
    const before = this.transcript?.steps ?? 0
    await this.proc.paste(text)
    await sleep(Math.min(1500, 120 + text.length / 50))
    this.proc.enter()
    // the input reached agy once it is busy or the transcript has it
    const sent = await this.proc.waitFor([BUSY], 8_000).then(() => true, () => false)
    if (!sent && (this.transcript?.steps ?? 0) === before) {
      this.log("enter didn't take; pressed again")
      this.proc.enter()
    }
  }

  // answer gives the parked tool calls their results, in the order they
  // were given, and streams what agy does next into reply
  answer(results, text, reply) {
    this.begin(reply)
    this.readScreen()
    const byId = new Map(results.map((r) => [r.id, r]))
    const calls = this.pending.filter((c) => c.emitted)
    this.pending = this.pending.filter((c) => !c.emitted)
    calls.forEach((c, i) => {
      const r = byId.get(c.id) ?? results[i]
      const content = r ? r.content.slice() : [{ type: "text", text: "The caller gave no result for this call." }]
      // words the caller sent beside its results reach the model with the
      // last one, as the user's (agy takes no message mid-turn otherwise)
      if (text && i === calls.length - 1) content.push({ type: "text", text: `<user_message>\n${text}\n</user_message>` })
      c.resolve({ content, isError: r?.isError === true })
    })
    clearTimeout(this.toolTimer)
  }

  begin(reply) {
    this.reply = reply
    this.lastRequest = reply.request
    this.state = "busy"
    this.usedAt = this.lastActive = Date.now()
    this.turnUsage = null
    this.stepUsage = null
    this.tapSaw = false
    this.stopped = null
    this.refusedSince = 0
    this.refusal = null
    this.screen?.stop()
    this.screen = null
    clearTimeout(this.idleTimer)
    reply.onCancel = () => this.cancel()
  }

  // finish ends the reply: end_turn, or tool_use with the calls agy waits on
  async finish(stop) {
    const reply = this.reply
    if (!reply) return
    // what the tap still reads of the model's reply comes first
    const end = Date.now() + 3000
    while (this.streams > 0 && Date.now() < end) await sleep(30)
    this.transcript?.read()
    // the step's words never reached the transcript: the screen tells them
    if (!this.tapSaw && this.screen && !this.screen.done) this.screen.final()
    this.screen?.stop()
    reply.usage = { ...reply.usage, ...(this.turnUsage ?? this.stepUsage ?? {}) }
    this.reply = null
    reply.finish(stop)
    this.usedAt = Date.now()
    if (stop === "tool_use") {
      this.state = "parked"
      this.toolTimer = setTimeout(() => this.giveUp("the caller didn't send the tool results in time"), TOOL_WAIT_MS)
    } else {
      this.state = "idle"
      this.idleTimer = setTimeout(() => this.bridge.retire(this, "idle"), IDLE_MS)
    }
    this.bridge.replied(this, reply)
  }

  // cancel is the caller gone mid-reply: agy is interrupted (Esc), and the
  // run waits for the turn again
  cancel() {
    if (this.state !== "busy" || this.cancelling) return
    this.log("caller went away: interrupting")
    this.cancelling = true
    this.reply = null
    this.screen?.stop()
    // the caller will send the turn again, under the key it came with: it
    // waits for this run (still busy) rather than start another on the
    // same conversation
    this.bridge.interrupted(this)
    this.proc.esc()
    setTimeout(() => this.proc.esc(), 300)
    this.ready(20_000).then(
      () => {
        this.cancelling = false
        if (this.state === "dead" || this.state === "retiring") return
        this.state = "idle"
        this.idleTimer = setTimeout(() => this.bridge.retire(this, "idle"), IDLE_MS)
      },
      () => {
        this.cancelling = false
        this.bridge.retire(this, "not idle after an interrupt")
      },
    )
  }

  giveUp(why) {
    this.log(why)
    for (const c of this.pending) c.resolve({ content: [{ type: "text", text: why }], isError: true })
    this.pending = []
    this.bridge.retire(this, why)
  }

  watch() {
    if (this.state !== "busy" || !this.reply) return
    // agy refuses the account itself (a Google account outside the regions
    // Antigravity serves): said on its screen, not as a model request
    const refusal = !this.reply.said && refusalOnScreen(this.proc.screen())
    if (refusal) {
      this.log(refusal.message)
      const reply = this.reply
      this.reply = null
      reply.failStatus = refusal.status
      reply.fail(refusal.message, "permission_error")
      this.cancel()
      return
    }
    if (Date.now() - this.lastActive > STALL_MS) {
      this.log("stalled")
      const reply = this.reply
      this.reply = null
      reply.fail("agy showed nothing for " + Math.round(STALL_MS / 1000) + "s")
      this.cancel()
    }
  }

  died(code) {
    this.log(`agy exited ${code}`)
    if (this.account.mode === "google" && this.tokenGiven) {
      const kept = takeToken(this.account.home, this.paths.home, this.tokenGiven)
      if (kept !== "unchanged") this.log(`renewed sign-in: ${kept}`)
    }
    const was = this.state
    this.state = "dead"
    clearInterval(this.watchdog)
    clearTimeout(this.idleTimer)
    clearTimeout(this.toolTimer)
    this.transcript?.stop()
    this.reg?.drop()
    for (const c of this.pending) c.resolve({ content: [{ type: "text", text: "agy ended" }], isError: true })
    this.pending = []
    if (this.reply) {
      const r = this.reply
      this.reply = null
      r.fail(`agy exited (${code}) mid-turn:\n${this.proc.screen().trim().slice(-800)}`)
    }
    this.bridge.gone(this, was)
  }

  async stop() {
    clearInterval(this.watchdog)
    clearTimeout(this.idleTimer)
    clearTimeout(this.toolTimer)
    await this.proc?.stop()
  }

  // ---- what agy tells -----------------------------------------------------

  followTranscript() {
    if (this.transcript || !this.conv) return
    const t = new Transcript(transcriptOf(this.paths.cli, this.conv), (s) => this.step(s))
    // a resumed conversation's earlier steps were told before
    this.transcript = t.skipToEnd().start()
  }

  knowConv(id) {
    if (!id || this.conv === id) return
    if (!this.conv) {
      this.conv = id
      this.log(`conversation ${id}`)
      this.followTranscript()
      // steps written before the transcript was followed are this turn's
      this.transcript.offset = 0
    }
  }

  step(s) {
    this.lastActive = Date.now()
    if (s.type === "PLANNER_RESPONSE") {
      this.stepUsage = stepUsage(s)
      // without the tap (a Google sign-in) the words come from the screen
      // as agy draws them, and the step, once agy writes it, tells what the
      // screen couldn't; with neither, the step tells all
      if (!this.tapSaw && this.reply) {
        const sc = this.screen
        sc?.stop()
        if (sc?.told) {
          const { rest, ok } = reconcile(sc.told, s.content ?? "")
          if (!ok) this.log("the screen's words differ from the transcript's; went on from the transcript")
          if (rest) this.reply.text(rest)
        } else {
          if (s.thinking) this.reply.think(s.thinking)
          if (s.content) this.reply.text(s.content)
        }
      }
    }
  }

  // modelStart is a model reply of the conversation's that the tap reads
  modelStart() {
    this.streams++
    if (NO_TAP) return this.countOnly()
    this.tapSaw = true
    this.lastActive = Date.now()
    let calls = 0
    let open = true
    const done = () => {
      if (!open) return
      open = false
      this.streams--
    }
    return {
      text: (t) => {
        this.lastActive = Date.now()
        this.refusedSince = 0
        this.reply?.text(t)
      },
      thought: (t) => {
        this.lastActive = Date.now()
        this.reply?.think(t)
      },
      call: (c) => {
        if (c?.name === "call_mcp_tool") this.expectCalls = ++calls
      },
      usage: (u) => {
        this.turnUsage = anthropicUsage(u)
      },
      end: done,
      fail: (status, text) => {
        this.log(`model request failed ${status}: ${String(text).slice(0, 300)}`)
        this.lastError = `${status} ${String(text).slice(0, 500)}`
        done()
        this.refused(status, text)
      },
    }
  }

  // refused is a model request the account's API turned away. agy retries
  // on its own; a turn that has said nothing and is still refused after
  // UPSTREAM_FAIL_MS is given up with the API's own status and words
  refused(status, text) {
    if (!(status === 429 || status >= 500 || status === 0) || !this.reply || this.reply.said) return
    let message = String(text ?? "")
    try {
      message = JSON.parse(message)?.error?.message ?? message
    } catch {}
    this.refusal = { status: status || 502, message: message.slice(0, 500) }
    this.reply.upstreamTrouble = true
    if (!this.refusedSince) this.refusedSince = Date.now()
    if (Date.now() - this.refusedSince < UPSTREAM_FAIL_MS) return
    const reply = this.reply
    this.log(`giving the turn up: refused for ${Math.round((Date.now() - this.refusedSince) / 1000)}s`)
    reply.failStatus = this.refusal.status
    reply.fail(`agy: the Gemini API answered ${this.refusal.status}: ${this.refusal.message}`, this.refusal.status === 429 ? "rate_limit_error" : "overloaded_error")
    this.cancel()
  }

  // readScreen follows this reply on agy's screen, from where it begins
  readScreen() {
    if (!SCREEN || (this.account.mode === "api" && !NO_TAP)) return
    const reply = this.reply
    this.screen = new ScreenStream(
      this.proc,
      (t) => {
        this.lastActive = Date.now()
        reply.text(t)
      },
      () => this.reply === reply && !this.tapSaw,
    ).mark()
  }

  // countOnly is the tap with AGY_PTY_NO_TAP: usage and refusals, no words
  countOnly() {
    let open = true
    const done = () => {
      if (!open) return
      open = false
      this.streams--
    }
    return {
      text: () => (this.lastActive = Date.now()),
      thought: () => (this.lastActive = Date.now()),
      call: (c) => {
        if (c?.name === "call_mcp_tool") this.expectCalls++
      },
      usage: (u) => (this.turnUsage = anthropicUsage(u)),
      end: done,
      fail: (status, text) => {
        this.lastError = `${status} ${String(text).slice(0, 500)}`
        done()
        this.refused(status, text)
      },
    }
  }

  // ---- the MCP server and the hooks ---------------------------------------

  mcp(req) {
    return handleMcp(req, this)
  }

  mcpTools() {
    return mcpTools(this.tools, this.names)
  }

  toolCall(mcpName, input, meta, signal) {
    this.knowConv(meta?.["antigravity.google/conversation_id"])
    this.lastActive = Date.now()
    const name = this.names.toCaller.get(mcpName)
    if (!name) return Promise.resolve({ content: [{ type: "text", text: `There is no tool ${mcpName}.` }], isError: true })
    return new Promise((resolve) => {
      const call = { id: toolUseId(), mcp: mcpName, name, input, resolve, emitted: false }
      this.pending.push(call)
      signal?.addEventListener("abort", () => {
        this.pending = this.pending.filter((c) => c !== call)
      })
      this.flushSoon()
    })
  }

  // flushSoon gives the caller the calls agy waits on: at once, or, when
  // the model's reply made more calls than have come, after a short wait
  // for the rest (agy may make them one at a time, so not long)
  flushSoon() {
    clearTimeout(this.flushTimer)
    const waiting = this.pending.filter((c) => !c.emitted).length + this.pending.filter((c) => c.emitted).length
    const wait = this.expectCalls > waiting ? 600 : 60
    this.flushTimer = setTimeout(() => this.flush(), wait)
  }

  flush() {
    const fresh = this.pending.filter((c) => !c.emitted)
    if (!fresh.length || !this.reply) return
    // the words before the calls, as far as the screen shows them
    if (!this.tapSaw && this.screen && !this.screen.done) this.screen.final()
    for (const c of fresh) {
      this.reply.toolUse(c.id, c.name, c.input)
      c.emitted = true
    }
    this.expectCalls = 0
    this.finish("tool_use")
  }

  async hook(event, p) {
    this.knowConv(p?.conversationId)
    this.lastActive = Date.now()
    if (event === "pre") {
      const t = p?.toolCall
      const ok = t?.name === "call_mcp_tool" && t?.args?.ServerName === MCP_SERVER && this.names.toCaller.has(t?.args?.ToolName)
      if (ok) return { decision: "allow" }
      this.log(`denied ${t?.name} ${JSON.stringify(t?.args ?? {}).slice(0, 200)}`)
      return { decision: "deny", reason: `Only the tools of the "${MCP_SERVER}" MCP server listed in your instructions exist here.` }
    }
    if (event === "stop") {
      this.stopped = p
      this.log(`stop ${p?.terminationReason} ${p?.error ?? ""}`)
      if (this.state === "busy" && this.reply && !this.pending.some((c) => !c.emitted)) {
        const reply = this.reply
        const err = p?.error || (p?.terminationReason && !/NO_TOOL_CALL|model_stop/i.test(p.terminationReason) ? p.terminationReason : "")
        // the screen says why a turn failed when the hook doesn't
        await sleep(150)
        this.transcript?.read()
        if (!reply.said && (err || this.lastError)) {
          this.reply = null
          this.state = "idle"
          reply.failStatus = this.refusal?.status
          reply.fail(`agy: ${err || "the model request failed"}${this.lastError ? ` (${this.lastError})` : ""}`, this.refusal?.status === 429 ? "rate_limit_error" : "api_error")
          this.bridge.replied(this, null)
        } else await this.finish("end_turn")
      }
      return {}
    }
    return {}
  }
}
