// The caller's tools as agy is given them: an MCP server named magpie.
// agy 1.2.17 loads MCP tools lazily (one call_mcp_tool, the schemas in
// files a default agent reads with view_file), and the bridge's agent has
// no built-in tools, so each tool's name, description and schema are in
// the agent's own prompt as well.

import { createHash } from "node:crypto"
import { MCP_SERVER } from "./config.mjs"
import { stableMcp } from "./mcpnames.mjs"

// Names maps the caller's tool names to names agy keeps as written
export class Names {
  constructor(tools) {
    this.toMcp = new Map()
    this.toCaller = new Map()
    for (const t of tools ?? []) {
      const n = stableMcp(t.name, this.toCaller)
      this.toMcp.set(t.name, n)
      this.toCaller.set(n, t.name)
    }
  }
}

// mcpTools is the caller's tools as tools/list gives them
export function mcpTools(tools, names) {
  return (tools ?? []).map((t) => ({
    name: names.toMcp.get(t.name),
    description: t.description ?? "",
    inputSchema: t.input_schema && typeof t.input_schema === "object" ? t.input_schema : { type: "object", properties: {} },
  }))
}

// toolChoiceLine is the request's tool_choice in words
function toolChoiceLine(choice, names) {
  if (!choice || choice.type === "auto") return ""
  if (choice.type === "any") return "You must call one of the tools in this turn."
  if (choice.type === "tool") return `You must call the tool ${names.toMcp.get(choice.name) ?? choice.name} in this turn.`
  if (choice.type === "none") return "Do not call any tool in this turn."
  return ""
}

// agentFile is the markdown agent agy runs as (--agent magpie): no
// built-in tools or default prompt sections, the caller's instructions as
// its system prompt, and the caller's tools
export function agentFile({ system, tools, names, toolChoice }) {
  const lines = [
    "---",
    "name: magpie",
    "description: Bridge agent; its tools are the caller's and run in the caller.",
    "mainAgent: true",
    "subagent: false",
    "hidden: true",
    "excludeDefaultComponents: true",
    "inheritMcp: true",
    "---",
    "# Instructions",
    system?.trim() || "You are a helpful assistant.",
  ]
  if (tools?.length) {
    lines.push(
      "",
      "# Tools",
      `Your tools are on the MCP server named "${MCP_SERVER}". Call one with call_mcp_tool: ServerName "${MCP_SERVER}", ToolName the tool's name below, Arguments an object that matches its schema. These are your only tools; there are no others, and you have no shell or file access except through them. Several independent calls may be made at once.`,
    )
    const line = toolChoiceLine(toolChoice, names)
    if (line) lines.push(line)
    for (const t of tools) {
      lines.push("", `## ${names.toMcp.get(t.name)}`)
      if (t.description?.trim()) lines.push(t.description.trim())
      lines.push("Schema: " + JSON.stringify(t.input_schema ?? { type: "object", properties: {} }))
    }
  } else {
    lines.push("", "# Tools", "You have no tools in this conversation. Answer directly.")
  }
  return lines.join("\n") + "\n"
}

export const toolsHash = (tools) =>
  createHash("sha256")
    .update(JSON.stringify((tools ?? []).map((t) => [t.name, t.description ?? "", t.input_schema ?? {}])))
    .digest("hex")
