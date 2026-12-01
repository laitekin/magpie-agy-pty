// AgyProcess is the official agy in its interactive mode, in a pseudo
// terminal of its own (Bun's), with a headless xterm keeping its screen.
// The screen is how the run knows agy is ready and answers what agy asks
// (the trust prompt, the first-run screens); what agy says goes through
// the tap and the transcript, not the screen.

import { createRequire } from "node:module"
import fs, { appendFileSync } from "node:fs"
import { COLS, ROWS, debug } from "./config.mjs"

const require = createRequire(import.meta.url)
const { Terminal } = require("@xterm/headless")

// every agy this host started, so none outlives it
export const live = new Set()

// tree is pid and every process under it. agy starts a language server
// of its own that leaves agy's process group, so the group alone isn't
// enough: a run ended by its group left that child behind, re-parented to
// init, one per run.
export function tree(pid) {
  const out = [pid]
  const kids = new Map()
  const add = (c, p) => {
    if (!c || !p) return
    if (!kids.has(p)) kids.set(p, [])
    kids.get(p).push(c)
  }
  if (process.platform === "linux") {
    // /proc: a container (magpie's image) may have no ps
    let pids = []
    try {
      pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))
    } catch {}
    for (const d of pids) {
      try {
        // the field after the name in parentheses, which may hold spaces
        const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8")
        add(Number(d), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
      } catch {}
    }
  } else {
    try {
      const r = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="])
      for (const line of r.stdout.toString().split("\n")) {
        const [c, p] = line.trim().split(/\s+/).map(Number)
        add(c, p)
      }
    } catch {}
  }
  for (let i = 0; i < out.length; i++) out.push(...(kids.get(out[i]) ?? []))
  return out
}

function killTree(pid, sig) {
  const all = tree(pid)
  try {
    process.kill(-pid, sig) // the pty made agy a session (and group) leader
  } catch {}
  for (const p of all) {
    try {
      process.kill(p, sig)
    } catch {}
  }
}

let reaping = false
function reapAll() {
  if (reaping) return
  reaping = true
  for (const p of live) if (p.pid) killTree(p.pid, "SIGKILL")
}
// magpie stops its plugin host by closing its stdin, and the host exits;
// a host killed outright closes the pty's master side, and agy, the
// session's leader, is hung up (its own session, so magpie's kill of the
// host's tree doesn't reach it). The host's own signal handling is left
// as it is.
export const reapAllNow = reapAll
process.on("exit", reapAll)

export class AgyProcess {
  constructor({ bin, args, cwd, env, log }) {
    this.bin = bin
    this.args = args
    this.cwd = cwd
    this.env = env
    this.log = log // a file the raw screen output goes to, when debugging
    this.term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true, scrollback: 5000 })
    this.listeners = new Set()
    this.ended = false
  }

  start() {
    // what the terminal answers (cursor position, colours) goes back to agy
    this.term.onData((d) => this.write(d))
    const dec = new TextDecoder()
    this.proc = Bun.spawn([this.bin, ...this.args], {
      cwd: this.cwd,
      env: this.env,
      terminal: {
        cols: COLS,
        rows: ROWS,
        data: (_t, d) => {
          const s = dec.decode(d, { stream: true })
          if (this.log && debug) appendFileSync(this.log, s)
          this.term.write(s, () => {
            for (const f of this.listeners) f()
          })
        },
      },
    })
    this.pid = this.proc.pid
    live.add(this)
    this.exited = this.proc.exited.then((code) => {
      this.ended = true
      this.code = code
      live.delete(this)
      for (const f of this.listeners) f()
      return code
    })
    return this
  }

  // screen is what the terminal shows now, a line a row
  screen() {
    const b = this.term.buffer.active
    const out = []
    for (let i = 0; i < this.term.rows; i++) out.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? "")
    return out.join("\n")
  }

  // onChange calls f after each write to the screen and at exit
  onChange(f) {
    this.listeners.add(f)
    return () => this.listeners.delete(f)
  }

  // waitFor resolves with the first of tests (regexps) the screen matches,
  // its index, or -1 at exit; it rejects after ms or when signal aborts
  waitFor(tests, ms, signal) {
    const list = Array.isArray(tests) ? tests : [tests]
    return new Promise((resolve, reject) => {
      let done = false
      const check = () => {
        if (done) return
        if (this.ended) return finish(resolve, -1)
        const s = this.screen()
        const i = list.findIndex((re) => re.test(s))
        if (i >= 0) finish(resolve, i)
      }
      const finish = (fn, v) => {
        done = true
        off()
        clearTimeout(timer)
        clearInterval(poll)
        signal?.removeEventListener("abort", onAbort)
        fn(v)
      }
      const onAbort = () => finish(reject, signal.reason ?? new Error("aborted"))
      const off = this.onChange(check)
      // the screen may change only by a redraw xterm has already taken in
      const poll = setInterval(check, 250)
      const timer = setTimeout(() => finish(reject, new Error(`agy: no ${list.map(String).join(" or ")} on screen after ${ms}ms\n${this.screen().trim().slice(-1500)}`)), ms)
      signal?.addEventListener("abort", onAbort, { once: true })
      check()
    })
  }

  write(s) {
    if (this.ended || !this.proc?.terminal) return
    try {
      this.proc.terminal.write(s)
    } catch {}
  }

  // paste types text as a paste, so its new lines don't send it; long text
  // goes in pieces, which a pty takes better than one large write
  async paste(text) {
    const body = text.replace(/\r\n?/g, "\n")
    this.write("\x1b[200~")
    for (let i = 0; i < body.length; i += 2048) {
      this.write(body.slice(i, i + 2048))
      if (body.length > 2048) await Bun.sleep(15)
    }
    this.write("\x1b[201~")
  }

  enter() {
    this.write("\r")
  }

  esc() {
    this.write("\x1b")
  }

  async stop() {
    if (!this.pid) return
    // the tree is taken before agy ends: its children are re-parented
    // once it has
    const all = tree(this.pid)
    for (const p of all) {
      try {
        process.kill(p, "SIGTERM")
      } catch {}
    }
    const t = setTimeout(() => {
      for (const p of all) {
        try {
          process.kill(p, "SIGKILL")
        } catch {}
      }
    }, 3000)
    await this.exited
    // a child that outlived agy's SIGTERM
    await Bun.sleep(300)
    for (const p of all.slice(1)) {
      try {
        process.kill(p, "SIGKILL")
      } catch {}
    }
    clearTimeout(t)
  }
}
