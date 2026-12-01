// Settings of the bridge. Each can be set from the environment of the
// process that hosts the plugin (magpie's plugin host inherits magpie's).

import os from "node:os"
import path from "node:path"

export const PROVIDER = "agy-pty"

const num = (k, d) => {
  const v = Number(process.env[k])
  return Number.isFinite(v) && v > 0 ? v : d
}

// the official agy binary; its installer puts it in ~/.local/bin
export const AGY_BIN = process.env.AGY_PTY_BIN || path.join(os.homedir(), ".local", "bin", "agy")

// where conversations' homes, the shared files and the session index live
export const DATA_DIR = process.env.AGY_PTY_DATA || path.join(os.homedir(), ".local", "state", "magpie-agy-pty")

export const COLS = 200
export const ROWS = 50

// agy up and ready for input
export const START_MS = num("AGY_PTY_START_MS", 90_000)
// a run waiting for its next turn is let go after this; its conversation
// stays on disk and is resumed with --conversation
export const IDLE_MS = num("AGY_PTY_IDLE_MS", 10 * 60_000)
// a tool call handed to the caller waits this long for its result
export const TOOL_WAIT_MS = num("AGY_PTY_TOOL_WAIT_MS", 30 * 60_000)
// a turn that shows nothing for this long is interrupted
export const STALL_MS = num("AGY_PTY_STALL_MS", 5 * 60_000)
// a turn whose model requests the account's API keeps refusing (429,
// 5xx) with nothing said yet is given up after this, with that status, so
// magpie can rest the account or go elsewhere; agy alone retries for minutes
export const UPSTREAM_FAIL_MS = num("AGY_PTY_UPSTREAM_FAIL_MS", 20_000)
// agy processes alive at once, per account; idle ones go first
export const MAX_RUNS = num("AGY_PTY_MAX_RUNS", 4)
// a conversation's home is removed after this long unused
export const KEEP_HOMES_MS = num("AGY_PTY_KEEP_HOMES_MS", 7 * 24 * 3600_000)

// the MCP server name agy is given; its tools are called mcp(magpie/<tool>)
export const MCP_SERVER = "magpie"

// models agy lists for a Gemini API key (agy models, 1.2.17); the list a
// signed-in account gets is read from agy itself
export const DEFAULT_MODELS = [
  ["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"],
  ["gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"],
  ["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"],
  ["gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"],
  ["gemini-3.7-flash-medium", "Gemini 3.7 Flash (Medium)"],
  ["gemini-3.7-flash-low", "Gemini 3.7 Flash (Low)"],
  ["gemini-3.6-flash-high", "Gemini 3.6 Flash (High)"],
  ["gemini-3.6-flash-medium", "Gemini 3.6 Flash (Medium)"],
  ["gemini-3.6-flash-low", "Gemini 3.6 Flash (Low)"],
  ["gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"],
  ["gemini-3.1-pro-low", "Gemini 3.1 Pro (Low)"],
]

// a reply the tap can't see (a Google sign-in) streams from agy's screen;
// 0 tells it a step at a time, from the transcript, instead
export const SCREEN = process.env.AGY_PTY_SCREEN !== "0"
// for testing the screen with an API key: the tap still forwards and
// counts, but tells no words
export const NO_TAP = process.env.AGY_PTY_NO_TAP === "1"

export const debug = process.env.AGY_PTY_DEBUG === "1"
