// Bridge finds the run a request goes on in, by the conversation it
// carries: the key of its messages up to its last assistant reply is the
// key the run registered when it gave that reply. A run that waits is told
// only the new turn (or answers its parked tool calls); a run let go is
// resumed from its HOME with --conversation; only a conversation the
// bridge has never seen is told its history, once.

import fs from "node:fs"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { Run } from "./run.mjs"
import { tree } from "./pty.mjs"
import { Index, sweep } from "./home.mjs"
import { Reply, systemText, split, chain, contextHash, turnParts, renderHistory, errorResponse } from "./anthropic.mjs"
import { DATA_DIR, MAX_RUNS, UPSTREAM_FAIL_MS, debug } from "./config.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class Bridge {
  constructor() {
    this.runs = new Set()
    this.waiting = new Map() // key → run that holds that conversation now
    this.index = new Index() // key → {id, conv, model, ctx, owner}
    this.owns = this.holdData()
    this.reapOrphans()
    if (this.owns) sweep(new Set())
    this.sweeper = setInterval(() => {
      if (!this.owns) return
      this.reapOrphans()
      sweep(new Set([...this.runs].map((r) => r.id)))
    }, 3600_000)
    this.sweeper.unref?.()
  }

  log(s) {
    if (debug) console.error(`[agy-pty] ${s}`)
  }

  // ---- a request ----------------------------------------------------------

  async handle(body, account, owner, signal) {
    const model = String(body.model ?? "").trim()
    if (!model) return errorResponse(400, "no model", "invalid_request_error")
    const messages = Array.isArray(body.messages) ? body.messages : []
    if (!messages.length) return errorResponse(400, "no messages", "invalid_request_error")
    // the caller's own tools; a server tool (web search and the like) has
    // no schema the caller runs
    const tools = (body.tools ?? []).filter((t) => t?.name && (t.input_schema || !t.type || t.type === "custom"))
    const system = systemText(body.system)
    const ctx = contextHash(system, tools)
    const { prefix, turn } = split(messages)
    const keys = chain(messages)
    const prefixKey = keys[prefix.length]
    const parts = turnParts(turn)
    const thinking = ["enabled", "adaptive"].includes(body.thinking?.type)
    const reply = new Reply({ model, stream: body.stream === true, thinking })
    reply.request = { messages, keys, prefixKey, model, ctx, owner }
    if (parts.images) parts.text += `\n\n(${parts.images} image(s) were attached; this bridge passes text only.)`

    // the run whose reply this conversation ends with, or the run whose
    // turn this very request was, interrupted
    let retried = false
    let run = prefix.length ? this.waiting.get(prefixKey) : undefined
    if (!run) {
      run = this.waiting.get(keys[keys.length - 1])
      retried = !!run
    }
    if (run && (!run.alive || run.owner !== owner)) run = null
    // a request sent again while its run still answers the first
    if (run && run.state === "busy") {
      const end = Date.now() + 20_000
      while (run.state === "busy" && Date.now() < end) await sleep(100)
      if (run.state === "busy") run = null
    }
    try {
      if (run?.state === "parked") {
        // words alone, with no results, still answer the calls agy waits
        // on: each says it got none, and the words go with the last
        this.log(`answer ${parts.results.length} tool result(s) in ${run.id.slice(0, 8)}`)
        this.waiting.delete(prefixKey)
        run.answer(parts.results, parts.text, reply)
      } else if (run?.state === "idle" && (run.ctx !== ctx || run.model !== model)) {
        // the caller's instructions, tools or model changed: the same
        // conversation goes on in a run started with them
        this.log(`restart ${run.id.slice(0, 8)}: ${run.model !== model ? "model" : "instructions or tools"} changed`)
        const saved = { id: run.id, conv: run.conv }
        this.waiting.delete(prefixKey)
        await this.retire(run, "changed")
        run = await this.open({ ...saved, owner, account, model, ctx, system, tools, toolChoice: body.tool_choice }, signal)
        await run.turn(this.wordsFor(parts), reply)
      } else if (run?.state === "idle" && (parts.text || parts.results.length)) {
        this.log(`turn in ${run.id.slice(0, 8)}${retried ? " (sent again)" : ""}`)
        this.waiting.delete(retried ? keys[keys.length - 1] : prefixKey)
        await run.turn(this.wordsFor(parts), reply)
      } else {
        const saved = this.index.get(prefixKey)
        if (saved && saved.owner === owner && saved.conv && fs.existsSync(path.join(DATA_DIR, "convs", saved.id))) {
          this.log(`resume ${saved.id.slice(0, 8)} conversation ${saved.conv}`)
          run = await this.open({ id: saved.id, conv: saved.conv, owner, account, model, ctx, system, tools, toolChoice: body.tool_choice }, signal)
          await run.turn(this.wordsFor(parts), reply)
        } else {
          const id = randomBytes(12).toString("hex")
          this.log(`new ${id.slice(0, 8)} (${prefix.length} earlier messages)`)
          run = await this.open({ id, owner, account, model, ctx, system, tools, toolChoice: body.tool_choice }, signal)
          const first = prefix.length || parts.results.length ? renderHistory(prefix, turn) : parts.text
          await run.turn(first || "Continue.", reply)
        }
      }
    } catch (e) {
      this.log(`request failed: ${e?.stack ?? e}`)
      if (run?.reply === reply) run.reply = null
      return errorResponse(e?.status ?? 502, `magpie-agy-pty: ${e?.message ?? e}`, e?.status === 429 ? "rate_limit_error" : "api_error")
    }
    signal?.addEventListener("abort", () => reply.onCancel?.(), { once: true })
    return this.respond(reply, signal)
  }

  // wordsFor is a turn as typed into a run that no longer waits on tool
  // calls: the results it brings become words
  wordsFor(parts) {
    if (!parts.results.length) return parts.text || "Continue."
    const res = parts.results.map((r) => `<tool_result>\n${r.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")}\n</tool_result>`).join("\n")
    return `${res}${parts.text ? "\n\n" + parts.text : ""}`
  }

  // respond answers once the reply has something to say: a reply that
  // fails before it says anything is an error status, which magpie can
  // try elsewhere, rather than a stream that ends in an error
  async respond(reply, signal) {
    if (!reply.stream) {
      await new Promise((resolve) => {
        const t = setInterval(() => {
          if (reply.stopReason || reply.failed || signal?.aborted) {
            clearInterval(t)
            resolve()
          }
        }, 30)
      })
      if (reply.failed && !reply.said) return errorResponse(reply.failStatus ?? 502, reply.failed)
      return reply.response()
    }
    // not longer than a client waits for headers: a model that thinks
    // before it writes (high effort, thinking not asked for) gets the
    // stream opened, kept alive by pings, and a later failure is an error
    // event in it
    // while the API is refusing, the headers wait for the turn's outcome,
    // so a refusal reaches magpie as its status
    const start = Date.now()
    const waiting = () => Date.now() - start < (reply.upstreamTrouble ? UPSTREAM_FAIL_MS + 30_000 : 8_000)
    while (!reply.said && !reply.stopReason && !reply.failed && !signal?.aborted && waiting()) await sleep(25)
    if (reply.failed && !reply.said) return errorResponse(reply.failStatus ?? 502, reply.failed, reply.failStatus === 429 ? "rate_limit_error" : "api_error")
    return reply.response()
  }

  // ---- runs ---------------------------------------------------------------

  async open(o, signal) {
    // one agy at a time in a conversation's HOME
    for (const r of this.runs) if (r.id === o.id && r.alive) await this.retire(r, "its conversation goes on in another run")
    await this.room(o.owner, signal)
    const run = new Run(this, o)
    this.runs.add(run)
    try {
      await run.start()
    } catch (e) {
      this.runs.delete(run)
      await run.stop().catch(() => {})
      throw e
    }
    return run
  }

  // room makes room for one more agy of an account: the run waiting
  // longest goes, idle ones before parked ones
  async room(owner, signal) {
    const end = Date.now() + 60_000
    for (;;) {
      const mine = [...this.runs].filter((r) => r.owner === owner && r.alive)
      if (mine.length < MAX_RUNS) return
      const idle = mine.filter((r) => r.state === "idle").sort((a, b) => a.usedAt - b.usedAt)
      const parked = mine.filter((r) => r.state === "parked" && Date.now() - r.usedAt > 120_000).sort((a, b) => a.usedAt - b.usedAt)
      const victim = idle[0] ?? parked[0]
      if (victim) {
        await this.retire(victim, "room for another conversation")
        continue
      }
      if (signal?.aborted || Date.now() > end) {
        const e = new Error(`all ${MAX_RUNS} agy runs of this account are busy`)
        e.status = 429
        throw e
      }
      await sleep(250)
    }
  }

  // replied is a run's reply given: the conversation as the caller now
  // holds it is the run's, under its key
  replied(run, reply) {
    if (!reply) return this.interrupted(run)
    const req = reply.request
    const after = chain([...req.messages, { role: "assistant", content: reply.content() }])
    const key = after[after.length - 1]
    run.key = key
    this.waiting.set(key, run)
    this.index.set(key, { id: run.id, conv: run.conv, model: run.model, ctx: run.ctx, owner: run.owner })
  }

  // interrupted is a turn that didn't end: the caller will send it again,
  // under the key it came with
  // interrupted is a turn that didn't end: the caller may send the same
  // request again, which finds the run by the key of all its messages (not
  // of those before the turn: a first turn's prefix is every new
  // conversation's)
  interrupted(run) {
    const req = run.lastRequest
    if (req) this.waiting.set(req.keys[req.keys.length - 1], run)
  }

  async retire(run, why) {
    this.log(`retire ${run.id.slice(0, 8)}: ${why}`)
    for (const [k, r] of this.waiting) if (r === run) this.waiting.delete(k)
    this.runs.delete(run)
    run.state = run.state === "dead" ? "dead" : "retiring"
    await run.stop().catch(() => {})
  }

  gone(run) {
    for (const [k, r] of this.waiting) if (r === run) this.waiting.delete(k)
    this.runs.delete(run)
  }

  // ---- processes another host left --------------------------------------

  // holdData marks the data folder as this host's while it runs: another
  // live host on the same folder keeps its processes, and this one doesn't
  // reap them
  holdData() {
    const lock = path.join(DATA_DIR, "host.pid")
    try {
      const other = Number(fs.readFileSync(lock, "utf8"))
      if (other && other !== process.pid) {
        try {
          process.kill(other, 0)
          return false
        } catch {}
      }
    } catch {}
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(lock, String(process.pid))
    return true
  }

  // reapOrphans ends the agy processes a host before this one left (it
  // was killed, or a child outlived its run): any agy whose HOME is one
  // of this plugin's conversation homes and that no run of this host holds
  reapOrphans() {
    if (!this.owns) return 0
    const mine = new Set()
    for (const r of this.runs) for (const p of r.proc ? tree(r.proc.pid) : []) mine.add(p)
    const homes = path.join(DATA_DIR, "convs") + path.sep
    let n = 0
    for (const { pid, bin, home } of agyProcesses()) {
      if (mine.has(pid) || !home.startsWith(homes)) continue
      try {
        process.kill(pid, "SIGKILL")
        n++
      } catch {}
    }
    if (n) this.log(`ended ${n} agy process(es) no run holds`)
    return n
  }
}


// agyProcesses is every agy running, with its HOME: from ps -E on macOS,
// /proc on Linux
export function agyProcesses() {
  const out = []
  const isAgy = (bin) => /(^|\/)agy$/.test(bin)
  if (process.platform === "linux") {
    let pids = []
    try {
      pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))
    } catch {}
    for (const d of pids) {
      try {
        const bin = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0")[0]
        if (!isAgy(bin)) continue
        const env = fs.readFileSync(`/proc/${d}/environ`, "utf8").split("\0")
        out.push({ pid: Number(d), bin, home: (env.find((e) => e.startsWith("HOME=")) ?? "").slice(5) })
      } catch {}
    }
    return out
  }
  try {
    const r = Bun.spawnSync(["ps", "-A", "-E", "-ww", "-o", "pid=,command="])
    for (const line of r.stdout.toString().split("\n")) {
      const m = /^\s*(\d+)\s+(\S+)(.*)$/.exec(line)
      if (!m || !isAgy(m[2])) continue
      const h = / HOME=(\S+)/.exec(m[3])
      out.push({ pid: Number(m[1]), bin: m[2], home: h ? h[1] : "" })
    }
  } catch {}
  return out
}
