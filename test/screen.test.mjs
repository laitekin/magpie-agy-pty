import { test, expect } from "bun:test"
import fs from "node:fs"
import { render, reconcile } from "../lib/screen.mjs"

// frames of agy 1.5.20's screen while it drew one reply from a loopback
// Gemini API (a reply streamed 12 characters at a time): the lines below
// the header, as the bridge reads them (text and a style letter a cell)
const FRAMES = JSON.parse(fs.readFileSync(new URL("./fixtures/screen-frames.json", import.meta.url), "utf8"))
const MD =
  "Here is a plain paragraph that is long enough to wrap past the width of the terminal so we can see how agy wraps prose lines when the text runs on and on for a while, more than two hundred characters in total for sure, yes.\n\nA second paragraph with **bold words** and `inline code` inside.\n\n- first item\n- second item\n\n1. one\n2. two\n\n```js\nconst x = 1\n```\n\n## A heading\n\nThe end."

// the region up to the input box, as ScreenStream.lines cuts it
const region = (lines) => {
  const out = []
  for (const l of lines) {
    if (/^─{10,}/.test(l.text)) break
    out.push(l)
  }
  return out
}
const L = (text, st = "") => ({ text, st })

test("agy's real screen streams the reply as it is drawn, and the transcript ends it as written", () => {
  let told = ""
  let tells = 0
  for (const f of FRAMES) {
    const r = render(region(f.lines))
    if (!r.text.startsWith(told)) break // the screen froze: told stays
    if (r.text.length > told.length) tells++
    told = r.text
    if (r.frozen) break
  }
  // the reply came in many pieces, its bold and code told as markdown
  expect(tells).toBeGreaterThan(15)
  expect(told).toContain("A second paragraph with **bold words** and `inline code` inside.")
  expect(told).toContain("- first item\n- second item\n\n1. one\n2. two")
  // nothing of the code block, the heading or after
  expect(told).not.toContain("const")
  const { rest, ok } = reconcile(told, MD)
  expect(ok).toBe(true)
  expect(told + rest).toBe(MD)
})

test("what was told is always the start of what the screen shows next", () => {
  let told = ""
  for (const f of FRAMES) {
    const r = render(region(f.lines))
    if (!r.text.startsWith(told)) {
      // only once the code block is drawn
      expect(region(f.lines).some((l) => l.text.includes("const x"))).toBe(true)
      break
    }
    told = r.text
  }
})

test("the turn's echo, a thought and a spinner aren't the reply", () => {
  const r = render([
    L("> what is it?", "BBBBBBBBBBBBB"),
    L("  and more of the question", "BBBBBBBBBBBBBBBBBBBBBBBBBB"),
    L(""),
    L("▸ Thought for 3s, 120 tokens", "cccccccccccccccccccccccccccc"),
    L("  Considering what is asked"),
    L(""),
    L("  It is a kiwi."),
    L("⣻  Generating...", "   ccccccccccccc"),
    L("└ Tip: Use /context", "ccccccccccccccccccc"),
  ])
  expect(r).toEqual({ text: "It is a kiwi.", frozen: false })
})

test("a thought not closed yet hides what follows it", () => {
  const r = render([L("▸ Thought for 1s"), L("  still thinking about"), L("  the answer")])
  expect(r.text).toBe("")
  expect(r.open).toBe(true)
})

test("tool lines before the words are skipped, and after them end the step", () => {
  expect(render([L("● magpie/lookup(Look up) (ctrl+o to expand)", "c"), L("  The value is 555.")]).text).toBe("The value is 555.")
  const r = render([L("  Let me check."), L("● magpie/lookup({\"name\":\"a\"})"), L("  more")])
  expect(r.text).toBe("Let me check.")
  expect(r.end).toBe(true)
})

test("a styled run at the end of the last line waits, since it may grow", () => {
  expect(render([L("  The answer is kiw", "                BBB")]).text).toBe("The answer is")
  expect(render([L("  The answer is kiw", "                BBB")], { final: true }).text).toBe("The answer is **kiw**")
  expect(render([L("  The answer is kiwi.", "                BBBB ")]).text).toBe("The answer is **kiwi**.")
})

test("headings, code lines and tables freeze the screen", () => {
  expect(render([L("  Intro."), L(""), L("  A heading", "  BBBBBBBBB")])).toEqual({ text: "Intro.", frozen: true })
  expect(render([L("  Intro."), L(""), L("    x = 1", "    BBBBB")]).frozen).toBe(true)
  expect(render([L("  Intro."), L("  │ a │ b │")]).frozen).toBe(true)
})

test("wrapped lines join with a space, list items and their continuations keep their lines", () => {
  const r = render([L("  one two"), L("  three"), L(""), L("  • item one that"), L("    wraps on"), L("  • item two")], { final: true })
  expect(r.text).toBe("one two three\n\n- item one that wraps on\n- item two")
})

test("reconcile goes on past markdown the screen didn't show", () => {
  expect(reconcile("The secret word in slot A is tangerine", "The secret word in slot A is **tangerine**.")).toEqual({ rest: "**.", ok: true })
  expect(reconcile("- one\n- two", "* one\n* two\n* three")).toEqual({ rest: "\n* three", ok: true })
  expect(reconcile("Intro.\n\n``", "Intro.\n\n```py\nx\n```")).toEqual({ rest: "`py\nx\n```", ok: true })
  expect(reconcile("", "all of it")).toEqual({ rest: "all of it", ok: true })
})

test("reconcile says when the screen's words aren't the step's", () => {
  const r = reconcile("Hello wrld", "Hello world, again")
  expect(r.ok).toBe(false)
  expect(r.rest).toBe("orld, again")
})
