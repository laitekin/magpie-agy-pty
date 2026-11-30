// Transcript follows a conversation's transcript_full.jsonl, which agy
// writes a step a line once the step is done: the user's input, each model
// response (its text, thinking, tool calls and tokens) and each tool's
// result. It is where a turn's words come from when the tap can't see them
// (a Google sign-in), and its token counts stand in for the tap's.

import fs from "node:fs"

export class Transcript {
  constructor(file, onStep) {
    this.file = file
    this.onStep = onStep
    this.offset = 0
    this.part = ""
    this.steps = 0
  }

  // skip starts at the transcript's end: what a resumed conversation had
  // was told before
  skipToEnd() {
    try {
      this.offset = fs.statSync(this.file).size
    } catch {
      this.offset = 0
    }
    return this
  }

  start(every = 150) {
    this.timer = setInterval(() => this.read(), every)
    return this
  }

  stop() {
    clearInterval(this.timer)
    this.read()
  }

  read() {
    let fd
    try {
      fd = fs.openSync(this.file, "r")
    } catch {
      return
    }
    try {
      const size = fs.fstatSync(fd).size
      if (size < this.offset) this.offset = 0 // rewritten
      if (size === this.offset) return
      const buf = Buffer.alloc(size - this.offset)
      fs.readSync(fd, buf, 0, buf.length, this.offset)
      this.offset = size
      this.part += buf.toString("utf8")
      let i
      while ((i = this.part.indexOf("\n")) >= 0) {
        const line = this.part.slice(0, i)
        this.part = this.part.slice(i + 1)
        if (!line.trim()) continue
        try {
          this.steps++
          this.onStep(JSON.parse(line))
        } catch {}
      }
    } finally {
      fs.closeSync(fd)
    }
  }
}

// stepUsage is a PLANNER_RESPONSE step's tokens as Anthropic counts them
export function stepUsage(s) {
  const n = (v) => Number(v) || 0
  const cached = n(s.cache_read_tokens)
  return {
    input_tokens: Math.max(0, n(s.input_tokens) - cached),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: n(s.output_tokens),
  }
}
