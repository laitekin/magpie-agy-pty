// listModels is what `agy models` lists for an account: "<id>\t<name>" a
// line. It runs in a HOME of its own per account, kept for an hour.

import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { AGY_BIN, DATA_DIR } from "./config.mjs"
import { googleModels, parseModels } from "./accounts.mjs"

const cache = new Map()
const HOUR = 3600_000

export async function listModels(a) {
  const key = createHash("sha256").update([a.mode, a.key ?? "", a.baseUrl ?? "", a.home ?? ""].join("\0")).digest("hex").slice(0, 16)
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < HOUR) return hit.models
  const models = a.mode === "google" ? await googleModels(a.home, a.proxy) : await keyModels(a, key)
  if (models.length) cache.set(key, { at: Date.now(), models })
  return models
}

async function keyModels(a, key) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(GEMINI_|GOOGLE_|ANTIGRAVITY_)/.test(k)) delete env[k]
  const home = path.join(DATA_DIR, "probe", key)
  const cli = path.join(home, ".gemini", "antigravity-cli")
  fs.mkdirSync(cli, { recursive: true })
  fs.writeFileSync(path.join(cli, "settings.json"), JSON.stringify({ modelProvider: "gemini" }))
  env.GEMINI_API_KEY = a.key
  if (a.baseUrl) env.GOOGLE_GEMINI_BASE_URL = a.baseUrl
  env.HOME = home
  // agy's updater would replace the user's agy (it starts detached)
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1"
  if (a.proxy) for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) env[k] = a.proxy
  env.NO_PROXY = env.no_proxy = "localhost,127.0.0.1,::1"
  const p = Bun.spawn([AGY_BIN, "models"], { env, cwd: home, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const t = setTimeout(() => p.kill(), 30_000)
  const out = await new Response(p.stdout).text()
  await p.exited
  clearTimeout(t)
  return parseModels(out)
}
