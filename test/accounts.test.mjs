import { test, expect, beforeAll, afterAll } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pty-accounts-"))
process.env.AGY_PTY_DATA = path.join(tmp, "data")
const acc = await import("../lib/accounts.mjs")
const { accountOf } = await import("../index.mjs")

const token = (n) => Buffer.from(JSON.stringify({ token: { access_token: "a" + n, refresh_token: "r" + n, expiry: "2030-01-01T00:00:00Z" } }))

// a stand-in for `agy acp --login`: prints Google's link, reads a code, and
// with "good" writes the token where agy does, as agy run over SSH does
// a new executable's first run can take seconds on macOS (its check of a
// new file), so the tests that start it leave the login's wait room
const fake = path.join(tmp, "fake-agy")
beforeAll(() => {
  fs.writeFileSync(
    fake,
    `#!/bin/sh
[ "$1 $2" = "acp --login" ] || { echo "Usage: agy"; exit 2; }
[ -n "$SSH_CONNECTION" ] || { echo "no SSH_CONNECTION: would use the keyring"; exit 3; }
echo "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y to sign in"
read code
if [ "$code" = "good" ]; then
  mkdir -p "$HOME/.gemini/antigravity-cli"
  printf '{"token":{"access_token":"a","refresh_token":"r","expiry":"2030-01-01T00:00:00Z"}}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
  exit 0
fi
echo "oauth2: invalid_grant"
exit 1
`,
    { mode: 0o755 },
  )
})
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

test("agy's sign-in gives its link and keeps the token in the account's HOME", async () => {
  const home = path.join(tmp, "h1")
  fs.mkdirSync(home, { recursive: true })
  const login = await acc.startLogin(home, "", { bin: fake, startMs: 15_000 })
  expect(login.url).toStartWith("https://accounts.google.com/o/oauth2/v2/auth?")
  expect(await login.finish("good")).toEqual({ ok: true })
  expect(fs.existsSync(acc.tokenFile(home))).toBe(true)
}, 30_000)

test("a code Google turns away says so", async () => {
  const home = path.join(tmp, "h2")
  fs.mkdirSync(home, { recursive: true })
  const login = await acc.startLogin(home, "", { bin: fake, startMs: 15_000 })
  const r = await login.finish("bad")
  expect(r.error).toContain("turned the code away")
  expect((await login.finish("good")).error).toContain("over")
}, 30_000)

test("an agy without acp --login is told apart", async () => {
  const other = path.join(tmp, "old-agy")
  fs.writeFileSync(other, "#!/bin/sh\necho 'Usage: agy [flags]'\nexit 2\n", { mode: 0o755 })
  const r = await acc.startLogin(path.join(tmp, "h3"), "", { bin: other, startMs: 15_000 })
  expect(r.error).toContain("acp --login")
}, 30_000)

test("a renewed token goes back to the account, unless the account changed", () => {
  const id = "a".repeat(24)
  const accHome = acc.googleHome(id)
  fs.mkdirSync(path.dirname(acc.tokenFile(accHome)), { recursive: true })
  fs.writeFileSync(acc.tokenFile(accHome), token(1))
  expect(acc.accountHomeExists(id)).toBe(true)
  expect(acc.accountHomeExists("../x")).toBe(false)
  const conv = path.join(tmp, "conv1")
  const given = acc.giveToken(id, conv)
  expect(fs.readFileSync(acc.tokenFile(conv)).equals(token(1))).toBe(true)
  expect(acc.takeToken(id, conv, given)).toBe("unchanged")
  fs.writeFileSync(acc.tokenFile(conv), token(2))
  expect(acc.takeToken(id, conv, given)).toBe("saved")
  expect(fs.readFileSync(acc.tokenFile(accHome)).equals(token(2))).toBe(true)
  // another conversation, given the first token, renewed it too: the
  // account's newer one stays
  const conv2 = path.join(tmp, "conv2")
  fs.mkdirSync(path.dirname(acc.tokenFile(conv2)), { recursive: true })
  fs.writeFileSync(acc.tokenFile(conv2), token(3))
  expect(acc.takeToken(id, conv2, token(1))).toBe("conflict")
  expect(fs.readFileSync(acc.tokenFile(accHome)).equals(token(2))).toBe(true)
  // a broken renewal never replaces a good token
  fs.writeFileSync(acc.tokenFile(conv), "{oops")
  expect(acc.takeToken(id, conv, token(2))).toBe("invalid")
})

test("agy's eligibility refusal is a 403 that names the location", () => {
  const r = acc.refusalOnScreen("x\nEligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.\ny")
  expect(r.status).toBe(403)
  expect(r.message).toContain("current location")
  expect(acc.refusalOnScreen("? for shortcuts")).toBeNull()
})

test("a Google sign-in is read as a Google account, a key as a key", () => {
  expect(accountOf({ type: "api", key: "agy-pty-google:x", metadata: { google: "abc", proxy: "http://p" } })).toEqual({ mode: "google", home: "abc", proxy: "http://p" })
  expect(accountOf({ type: "api", key: "k", metadata: { baseUrl: "https://b" } })).toEqual({ mode: "api", key: "k", baseUrl: "https://b", proxy: "" })
  expect(accountOf(null)).toBeNull()
})

test("agy models' lines are parsed, other output left out", () => {
  expect(acc.parseModels("Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nbad line\n")).toEqual([["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"]])
})
