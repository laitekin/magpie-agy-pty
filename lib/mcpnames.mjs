// An MCP tool name agy and Gemini keep as written: [A-Za-z0-9_-], at most
// 64 characters. A name that would change is made of those characters and
// given a hash of the whole name, so a.b and a_b stay apart and a name is
// the same in every run (the rule of magpie's Claude bridge, bridgeNames).

import { createHash } from "node:crypto"

const MAX = 64

export function stableMcp(name, taken = new Map()) {
  const s = String(name ?? "")
  let n = s
  if (!/^[A-Za-z0-9_-]+$/.test(s) || s.length > MAX || /_[0-9a-f]{12}$/.test(s)) {
    const h = createHash("sha256").update(s).digest("hex").slice(0, 12)
    const base = s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX - 13) || "tool"
    n = `${base}_${h}`
  }
  // a clash of two different names keeps both
  let i = 2
  const was = n
  while (taken.has(n) && taken.get(n) !== s) n = `${was.slice(0, MAX - 3)}_${i++}`
  return n
}
