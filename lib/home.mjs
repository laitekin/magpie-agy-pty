// A conversation's own HOME for agy: its settings, MCP server, hooks and
// agent, written before each start (the bridge's port and the run's token
// change), and its conversation kept there, so a later run resumes it with
// --conversation. Two conversations never share a HOME: agy's MCP config is
// one per HOME, and each conversation's tools are its own.

import fs from "node:fs"
import path from "node:path"
import { DATA_DIR, MCP_SERVER, KEEP_HOMES_MS } from "./config.mjs"

const j = (...p) => path.join(...p)
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, file)
}
const readJSON = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

export const convDir = (id) => j(DATA_DIR, "convs", id)

// prepare writes a conversation's HOME for a start and answers its paths
export function prepare({ id, mode, model, toolNames, agent, endpoint, hookUrl }) {
  const root = convDir(id)
  const home = j(root, "home")
  fs.mkdirSync(j(root, "work"), { recursive: true })
  // agy keeps the trust under the folder's real path (/private/tmp on macOS)
  const work = fs.realpathSync(j(root, "work"))
  const cli = j(home, ".gemini", "antigravity-cli")
  const config = j(home, ".gemini", "config")
  fs.mkdirSync(cli, { recursive: true })

  // settings: the trust of the work folder (as agy writes it, with and
  // without the slash), the caller's tools allowed without asking, and,
  // with a key, the Gemini API as the backend
  const settingsFile = j(cli, "settings.json")
  const was = readJSON(settingsFile, {})
  const settings = {
    ...was,
    model,
    trustedWorkspaces: [...new Set([...(was.trustedWorkspaces ?? []), work + "/", work])],
    permissions: { ...(was.permissions ?? {}), allow: (toolNames ?? []).map((n) => `mcp(${MCP_SERVER}/${n})`) },
  }
  if (mode === "api") settings.modelProvider = "gemini"
  else delete settings.modelProvider
  write(settingsFile, JSON.stringify(settings, null, 2))

  // the first-run screens are done: with a key there is no Google account
  // to share data from; a signed-in account's home is set up by its
  // sign-in (accounts.mjs), where the data-sharing box is left unticked
  const onboarding = j(cli, "cache", "onboarding.json")
  if (mode === "api" && !fs.existsSync(onboarding)) {
    write(onboarding, JSON.stringify({ consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true }))
  }

  write(j(config, "mcp_config.json"), JSON.stringify({ mcpServers: { [MCP_SERVER]: { url: endpoint } } }, null, 2))
  const curl = (to, max) => `curl -s -m ${max} -H 'content-type: application/json' --data-binary @- '${to}'`
  write(
    j(config, "hooks.json"),
    JSON.stringify(
      {
        "magpie-bridge": {
          PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: curl(hookUrl + "/pre", 20), timeout: 25 }] }],
          Stop: [{ type: "command", command: curl(hookUrl + "/stop", 10), timeout: 15 }],
        },
      },
      null,
      2,
    ),
  )
  write(j(config, "agents", "magpie.md"), agent)

  shareEncoder(cli)
  touch(root)
  return { root, home, work, cli }
}

// webm_encoder (12MB) is the same in every HOME: each new one gets a hard
// link to the first one agy unpacked
function shareEncoder(cli) {
  const shared = j(DATA_DIR, "shared", "webm_encoder")
  const own = j(cli, "bin", "webm_encoder")
  try {
    if (fs.existsSync(shared) && !fs.existsSync(own)) {
      fs.mkdirSync(path.dirname(own), { recursive: true })
      fs.linkSync(shared, own)
    }
  } catch {}
}

export function keepEncoder(cli) {
  const shared = j(DATA_DIR, "shared", "webm_encoder")
  const own = j(cli, "bin", "webm_encoder")
  try {
    if (!fs.existsSync(shared) && fs.existsSync(own)) {
      fs.mkdirSync(path.dirname(shared), { recursive: true })
      fs.linkSync(own, shared)
    }
  } catch {}
}

function touch(root) {
  try {
    fs.writeFileSync(j(root, ".used"), String(Date.now()))
  } catch {}
}

// transcriptOf is the transcript of a HOME's conversation
export const transcriptOf = (cli, conv) => j(cli, "brain", conv, ".system_generated", "logs", "transcript_full.jsonl")

// sweep removes homes unused for KEEP_HOMES_MS, but those in use
export function sweep(inUse) {
  const dir = j(DATA_DIR, "convs")
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  const now = Date.now()
  for (const n of names) {
    if (inUse.has(n)) continue
    let at = 0
    try {
      at = Number(fs.readFileSync(j(dir, n, ".used"), "utf8")) || fs.statSync(j(dir, n)).mtimeMs
    } catch {}
    if (now - at > KEEP_HOMES_MS) fs.rmSync(j(dir, n), { recursive: true, force: true })
  }
}

// Index keeps which conversation (and HOME) holds a conversation's state,
// by the key of the messages it had, across host restarts
export class Index {
  constructor() {
    this.file = j(DATA_DIR, "index.json")
    this.map = new Map(Object.entries(readJSON(this.file, {})))
  }
  get(key) {
    return this.map.get(key)
  }
  set(key, v) {
    this.map.set(key, { ...v, at: Date.now() })
    // the index stays small: a week of entries, the latest 2000
    const cut = Date.now() - KEEP_HOMES_MS
    const live = [...this.map].filter(([, x]) => x.at > cut).sort((a, b) => b[1].at - a[1].at).slice(0, 2000)
    this.map = new Map(live)
    try {
      write(this.file, JSON.stringify(Object.fromEntries(this.map)))
    } catch {}
  }
}
