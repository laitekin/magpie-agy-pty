// A Google account's agy sign-in. agy signs in itself (`agy acp --login`,
// the way the agy-tui-bridge plugin found): it prints Google's link, reads
// the code the page shows on its stdin, trades it and keeps the token in
// the account's HOME. The plugin never reads the token's fields; it copies
// the file into each conversation's HOME and takes a refreshed one back.
//
// agy keeps a sign-in in the system keyring unless it runs over SSH, where
// it writes <HOME>/.gemini/antigravity-cli/antigravity-oauth-token: every
// agy of a Google account is given SSH_CONNECTION, so each account's
// sign-in is its own file, not one keyring entry all of them share.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { AGY_BIN, DATA_DIR } from "./config.mjs"

export const googleHome = (id) => path.join(DATA_DIR, "accounts", String(id))
export const tokenFile = (home) => path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
export const accountHomeExists = (id) => !!id && /^[0-9a-f]{16,}$/.test(String(id)) && fs.existsSync(tokenFile(googleHome(id)))

const LOGIN_WAIT_MS = 15 * 60_000 // Google's link stays good this long
const LOGIN_START_MS = 30_000
const LOGIN_FINISH_MS = 60_000
const SIGN_IN_LINK = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/

// googleEnv is what an agy of a Google account runs with, HOME its own
export function googleEnv(home, proxy, parent = process.env) {
  const env = { ...parent }
  for (const k of Object.keys(env)) if (/^(GEMINI_|GOOGLE_|ANTIGRAVITY_|CLAUDE|ANTHROPIC_)/.test(k)) delete env[k]
  Object.assign(env, { HOME: home, SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", AGY_CLI_DISABLE_AUTO_UPDATE: "1" })
  env.NO_PROXY = env.no_proxy = ["localhost", "127.0.0.1", "::1", parent.NO_PROXY].filter(Boolean).join(",")
  if (proxy) for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) env[k] = proxy
  return env
}

const lastLine = (t) => String(t ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? ""
const kill = (child) => {
  try {
    child.stdin?.end()
  } catch {}
  try {
    child.kill()
  } catch {}
}

let pending = null // one sign-in at a time: a second ends the first's agy

// startLogin runs agy's sign-in in home and resolves with its link and
// finish(code), or with why it couldn't start
export function startLogin(home, proxy, { bin = AGY_BIN, waitMs = LOGIN_WAIT_MS, startMs = LOGIN_START_MS } = {}) {
  if (pending) kill(pending)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(bin, ["acp", "--login"], { env: googleEnv(home, proxy), cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] })
    } catch (e) {
      return resolve({ error: `couldn't run agy: ${e.message}` })
    }
    pending = child
    let out = ""
    let settled = false
    let exited = null
    const waiters = []
    const settle = (v) => {
      if (settled) return
      settled = true
      clearTimeout(startTimer)
      resolve(v)
    }
    const startTimer = setTimeout(() => {
      kill(child)
      settle({ error: `agy printed no sign-in link in ${startMs / 1000}s${lastLine(out) ? ` (${lastLine(out)})` : ""}` })
    }, startMs)
    const waitTimer = setTimeout(() => kill(child), waitMs)
    waitTimer.unref?.()
    const read = (d) => {
      out += d
      const link = SIGN_IN_LINK.exec(out)?.[0]
      if (link) settle({ url: link, finish })
    }
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", read)
    child.stderr.on("data", read)
    child.stdin.on("error", () => {})
    child.on("error", (e) => {
      exited = { code: null }
      waiters.splice(0).forEach((w) => w())
      settle({ error: `couldn't run agy: ${e.message}` })
    })
    child.on("close", (code) => {
      clearTimeout(waitTimer)
      if (pending === child) pending = null
      exited ??= { code }
      waiters.splice(0).forEach((w) => w())
      if (/Usage:/.test(out) && !SIGN_IN_LINK.test(out)) settle({ error: "this agy has no `agy acp --login`; update agy" })
      settle({ error: `agy ended before it printed a sign-in link${lastLine(out) ? `: ${lastLine(out)}` : ""}` })
    })

    // finish hands agy the code and waits for it to trade it
    async function finish(code, { signal, finishMs = LOGIN_FINISH_MS } = {}) {
      const value = String(code ?? "").trim()
      if (!value || /[\r\n]/.test(value)) {
        kill(child)
        return { error: "paste the code the sign-in page shows" }
      }
      if (exited) return { error: "this sign-in is over (its link waits 15 minutes); start it again" }
      const before = out.length
      const done = new Promise((r) => waiters.push(r))
      let timer
      const late = new Promise((r) => (timer = setTimeout(() => r("late"), finishMs)))
      const onAbort = () => kill(child)
      signal?.addEventListener?.("abort", onAbort, { once: true })
      try {
        child.stdin.write(value + "\n")
        if ((await Promise.race([done, late])) === "late") {
          kill(child)
          return { error: `agy didn't finish the sign-in in ${finishMs / 1000}s` }
        }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener?.("abort", onAbort)
      }
      if (exited.code === 0 && fs.existsSync(tokenFile(home))) return { ok: true }
      const said = lastLine(out.slice(before)) || lastLine(out)
      if (/invalid_grant/.test(said)) return { error: `Google turned the code away (mistyped, used, or from another sign-in page); start again. (${said})` }
      if (exited.code === 0) return { error: "agy said it signed in, but wrote no token file (is it keeping the sign-in in the keyring?)" }
      return { error: said || `agy exited ${exited.code}` }
    }
  })
}

// listGoogleModels is `agy models` for a signed-in account's HOME
export async function googleModels(id, proxy, bin = AGY_BIN) {
  const home = googleHome(id)
  const p = Bun.spawn([bin, "models"], { env: googleEnv(home, proxy), cwd: home, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
  const t = setTimeout(() => p.kill(), 30_000)
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  const code = await p.exited
  clearTimeout(t)
  const models = parseModels(out)
  if (!models.length) throw new Error(`agy lists no models for this account${lastLine(err || out) ? `: ${lastLine(err || out)}` : ` (exit ${code})`}`)
  return models
}

export function parseModels(out) {
  return String(out)
    .split("\n")
    .map((l) => l.split("\t"))
    .filter((x) => x.length >= 2 && /^[A-Za-z0-9][\w.\-]*$/.test(x[0].trim()))
    .map(([id, name]) => [id.trim(), name.trim()])
}

// signIn is the oauth method's authorize: a new account HOME, agy's link,
// and a callback that takes the page's code. The account is saved as a key
// (magpie renews no OAuth token of ours: agy renews its own) with the HOME's
// id in its metadata.
export async function signIn(inputs = {}, opts = {}) {
  const proxy = String(inputs?.proxy ?? "").trim()
  const id = randomBytes(12).toString("hex")
  const home = googleHome(id)
  try {
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 })
  } catch (e) {
    return { type: "failed", error: `couldn't make the account's folder: ${e.message}` }
  }
  const fail = (error) => {
    fs.rmSync(home, { recursive: true, force: true })
    return { type: "failed", error }
  }
  if (!fs.existsSync(AGY_BIN)) return fail(`agy isn't at ${AGY_BIN} (set AGY_PTY_BIN)`)
  const login = await startLogin(home, proxy)
  if (login.error) return fail(login.error)
  if (opts.signal?.aborted) return fail("the sign-in was cancelled")
  return {
    url: login.url,
    method: "code",
    instructions: "Sign in with Google, then paste the code the page shows.",
    callback: async (code, o = {}) => {
      const done = await login.finish(code, { signal: o.signal })
      if (done.error) return fail(done.error)
      try {
        await googleModels(id, proxy)
      } catch (e) {
        return fail(`agy signed in, but ${e.message}`)
      }
      return { type: "success", key: `agy-pty-google:${id}`, metadata: { google: id, proxy } }
    },
  }
}

// ---- a conversation's copy of the sign-in -----------------------------------

// giveToken copies the account's token into a conversation's HOME and
// answers what was given, to know later whether agy renewed it
export function giveToken(accountId, convHome) {
  const from = tokenFile(googleHome(accountId))
  const to = tokenFile(convHome)
  const bytes = fs.readFileSync(from)
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
  const tmp = `${to}.${process.pid}.tmp`
  fs.writeFileSync(tmp, bytes, { mode: 0o600 })
  fs.renameSync(tmp, to)
  return bytes
}

// validToken checks only the fields agy's saved sign-in was seen to have
function validToken(bytes) {
  try {
    const v = JSON.parse(bytes.toString("utf8"))
    return !!v.token?.access_token && !!v.token?.refresh_token && Number.isFinite(Date.parse(v.token?.expiry))
  } catch {
    return false
  }
}

// takeToken keeps a token agy renewed in a conversation's HOME as the
// account's, unless the account's changed meanwhile (another conversation
// renewed it first, or the user signed in again): written to a temp file
// and renamed, never logged
export function takeToken(accountId, convHome, given) {
  const file = tokenFile(googleHome(accountId))
  let current, renewed
  try {
    current = fs.readFileSync(file)
    renewed = fs.readFileSync(tokenFile(convHome))
  } catch (e) {
    return e.code === "ENOENT" ? "missing" : "unreadable"
  }
  if (!given || renewed.equals(given)) return "unchanged"
  if (!current.equals(given)) return "conflict"
  if (!validToken(renewed)) return "invalid"
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`
  try {
    fs.writeFileSync(tmp, renewed, { mode: 0o600, flag: "wx" })
    if (!fs.readFileSync(file).equals(given)) return "conflict"
    fs.renameSync(tmp, file)
    return "saved"
  } catch {
    return "unreadable"
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// eligibility is agy's own refusal of the account, as its screen says it
export function refusalOnScreen(screen) {
  if (/Eligibility check failed/i.test(screen) && /not (currently )?available in your location/i.test(screen)) {
    return { status: 403, message: "agy: this Google account can't use Antigravity from the current location (agy's eligibility check). A proxy for this account in a supported region may help." }
  }
  if (/Eligibility check failed/i.test(screen)) {
    const line = screen.split("\n").find((l) => /Eligibility check failed/i.test(l))?.trim()
    return { status: 403, message: `agy: ${line}` }
  }
  return null
}
