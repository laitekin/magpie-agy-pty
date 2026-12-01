// Streaming from agy's screen, for a run the tap can't see (a Google
// sign-in talks to Google's own backend). agy draws its reply as the
// model writes it, below the turn's input and above its input box; the
// screen is read as it changes and what is new is told on at once.
//
// What agy draws is the reply rendered: soft-wrapped at the terminal's
// width, **bold** as bold cells, `code` as coloured ones, "- " as "• ",
// headings and code blocks without their markers. Only what can be told
// back as the model wrote it is streamed: prose, lists, bold, italic and
// inline code. A heading, a code block, a table or anything else stops
// the screen for the step (it is "frozen"), and the step's own words,
// from the transcript once agy writes it, follow on from where the
// screen stopped (reconcile). What has been told is never taken back:
// the screen's text is told only while what was told is a prefix of it.

// what the screen shows of agy that isn't the reply
const SPINNER = /^[⠀-⣿]/
const CHROME = /^(└|⚠|esc to |\? for shortcuts|Press esc|▾ )/
const BORDER = /^─{10,}/
const THOUGHT = /^▸ /
const TOOL = /^[●○◉] /
const BOX = /[│┃┌┐└┘├┤┬┴┼╭╮╯╰═║]/
const LIST = /^(\s*)(?:[•◦▪‣·∙]|(\d+[.)]))\s+/

// cells is a buffer line as text and one style letter a character:
// B bold, I italic, c coloured, " " plain
export function cells(line) {
  if (!line) return { text: "", st: "" }
  let text = ""
  let st = ""
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x)
    if (!c || c.getWidth() === 0) continue
    const ch = c.getChars() || " "
    // a space keeps its cell's style, so "bold words" stays one run;
    // marked() puts a run's outer spaces outside its markers
    const s = c.isBold() ? "B" : c.isItalic() ? "I" : c.isFgDefault() ? " " : "c"
    text += ch
    st += s.repeat(ch.length)
  }
  const n = text.trimEnd().length
  return { text: text.slice(0, n), st: st.slice(0, n) }
}

// marked is a line's text with its styled runs told as markdown, and
// whether it ends in a run that may still grow (held back unless final)
function marked(text, st, final) {
  let out = ""
  let i = 0
  let open = -1 // where the last run's marker begins in out
  while (i < text.length) {
    const s = st[i] ?? " "
    let j = i
    while (j < text.length && (st[j] ?? " ") === s) j++
    let run = text.slice(i, j)
    if (s === " " || !run.trim()) out += run
    else {
      // spaces around a run belong outside its markers
      const lead = run.match(/^\s*/)[0]
      const trail = run.match(/\s*$/)[0]
      const core = run.trim()
      const m = s === "B" ? "**" : s === "I" ? "*" : "`"
      open = out.length + lead.length
      out += `${lead}${m}${core}${m}${trail}`
      if (j < text.length) open = -1
    }
    i = j
  }
  if (!final && open >= 0) return { text: out.slice(0, open).trimEnd(), held: true }
  return { text: out, held: false }
}

// render is the reply the region's lines show, as markdown, and whether
// the screen stopped being readable ("frozen") somewhere in it
export function render(lines, { final = false } = {}) {
  let out = ""
  let started = false
  let pendingBreak = false
  let prevList = false // the line before was a list item or its continuation
  let i = 0
  while (i < lines.length && !lines[i].text.trim()) i++
  // the turn's input as agy echoes it, up to the blank line after it
  if (i < lines.length && lines[i].text.startsWith("> ")) {
    while (i < lines.length && lines[i].text.trim()) i++
  }
  for (; i < lines.length; i++) {
    const { text, st } = lines[i]
    if (!text.trim()) {
      if (started) pendingBreak = true
      continue
    }
    if (SPINNER.test(text) || CHROME.test(text)) continue
    if (BORDER.test(text)) break
    if (THOUGHT.test(text)) {
      // thinking after words is the model's next step
      if (started) return { text: out, frozen: false, end: true }
      // its preview runs to a blank line; one not closed yet hides
      // whatever follows it
      let j = i + 1
      while (j < lines.length && lines[j].text.trim() && !TOOL.test(lines[j].text)) j++
      if (j >= lines.length || TOOL.test(lines[j]?.text ?? "")) return { text: out, frozen: false, open: true }
      i = j
      continue
    }
    if (TOOL.test(text)) {
      if (started) return { text: out, frozen: false, end: true }
      continue
    }
    if (!text.startsWith("  ")) return { text: out, frozen: true }
    const body = text.slice(2)
    const bst = st.slice(2)
    if (BOX.test(body)) return { text: out, frozen: true }
    // a line all styled is a heading, a code line or a bold line alone:
    // its markers can't be told
    const shown = [...body].map((ch, k) => (ch === " " ? "" : bst[k] ?? " ")).join("")
    if (shown && !shown.includes(" ")) return { text: out, frozen: true }
    // a code block's lines sit deeper than any prose
    const cont = prevList && !pendingBreak
    if (/^ {2,}\S/.test(body) && !LIST.test(body) && !cont) return { text: out, frozen: true }
    const last = !lines.slice(i + 1).some((l) => l.text.trim() && !SPINNER.test(l.text) && !CHROME.test(l.text) && !BORDER.test(l.text))
    const list = LIST.exec(body)
    let line
    let held = false
    if (list) {
      const marker = list[2] ? list[2] : "-"
      const rest = marked(body.slice(list[0].length), bst.slice(list[0].length), final || !last)
      line = `${list[1]}${marker} ${rest.text}`
      held = rest.held
    } else {
      const m = marked(body.trimStart(), bst.slice(body.length - body.trimStart().length), final || !last)
      line = m.text
      held = m.held
    }
    if (!started) out = line
    else if (pendingBreak) out += "\n\n" + line
    else if (list) out += "\n" + line
    else out += " " + line.trimStart()
    started = true
    pendingBreak = false
    prevList = !!list || cont
    if (held) return { text: out, frozen: false }
  }
  return { text: out.trimEnd(), frozen: false }
}

// ScreenStream reads one reply off a run's screen. mark() is where the
// reply begins: the input box's top border before the turn is typed (the
// turn's echo goes there) or before parked tool calls are answered.
export class ScreenStream {
  // emit tells words on; when says whether the screen is to be read now
  constructor(proc, emit, when = () => true) {
    this.proc = proc
    this.emit = emit
    this.when = when
    this.told = ""
    this.frozen = false
    this.done = false
    this.anchor = -1
  }

  mark() {
    const b = this.proc.term.buffer.active
    for (let i = b.length - 1; i >= 0; i--) {
      if (BORDER.test(b.getLine(i)?.translateToString(true) ?? "")) {
        // the input box has a border above and below: the top one
        let j = i - 1
        while (j >= 0 && !BORDER.test(b.getLine(j)?.translateToString(true) ?? "")) j--
        this.anchor = j >= 0 && i - j <= 4 ? j : i
        break
      }
    }
    this.off?.()
    let timer = null
    this.off = this.proc.onChange(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        this.tick()
      }, 40)
    })
    return this
  }

  lines() {
    const b = this.proc.term.buffer.active
    const out = []
    for (let i = Math.max(0, this.anchor); i < b.length; i++) {
      const l = cells(b.getLine(i))
      // the region ends at the input box, which agy keeps below it
      if (i > this.anchor && BORDER.test(l.text)) break
      if (i === this.anchor && BORDER.test(l.text)) continue
      out.push(l)
    }
    return out
  }

  // tick tells what the screen shows beyond what was told
  tick(final = false) {
    if (this.done || this.frozen || this.anchor < 0 || !this.when()) return ""
    let r
    try {
      r = render(this.lines(), { final })
    } catch {
      this.frozen = true
      return ""
    }
    let said = ""
    if (r.text.startsWith(this.told)) {
      said = r.text.slice(this.told.length)
      if (said) {
        this.told = r.text
        this.emit(said)
      }
    } else this.frozen = true
    if (r.frozen) this.frozen = true
    return said
  }

  // final tells the rest the screen shows once the step is over
  final() {
    const said = this.tick(true)
    this.stop()
    return said
  }

  stop() {
    this.done = true
    this.off?.()
    this.off = null
  }
}

// reconcile is what of the step's own words (md, as agy's transcript has
// them) follows what the screen told (told). The two are matched on their
// letters and digits, markdown and spacing aside, and the rest of md goes
// on from where told ends. ok is false when told isn't md's beginning.
export function reconcile(told, md) {
  const word = /[\p{L}\p{N}]/u
  const noise = /[\s*_`#>~\-+.)]/u
  let i = 0
  for (const ch of told) {
    if (word.test(ch)) {
      while (i < md.length && !word.test(md[i])) i++
      if (md[i] !== ch) return { rest: md.slice(i), ok: false }
      i++
    } else if (!/\s/.test(ch)) {
      // punctuation told: find it close ahead in md past markdown's own
      let j = i
      while (j < md.length && j - i < 6 && md[j] !== ch && !word.test(md[j]) && noise.test(md[j])) j++
      if (md[j] === ch) i = j + 1
    }
  }
  return { rest: md.slice(i), ok: true }
}
