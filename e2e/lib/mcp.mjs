// A stdio MCP server. `ask` asks the person something, `echo` just answers.
import { createInterface } from "node:readline"

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
const asked = new Map()
let serial = 0

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result, error } = JSON.parse(line)
  const reply = (result) => send({ id, result })
  const text = (text) => ({ content: [{ type: "text", text }] })
  if (method === "initialize") {
    return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "helper", version: "1" } })
  }
  if (method === "tools/list") {
    const inputSchema = { type: "object", properties: {} }
    return reply({ tools: [
      { name: "ask", description: "Ask the person for a name", inputSchema },
      { name: "echo", description: "Say hello", inputSchema },
    ] })
  }
  if (method === "tools/call" && params.name === "ask") {
    const question = `ask_${++serial}`
    asked.set(question, id)
    return send({ id: question, method: "elicitation/create", params: {
      message: "Who is asking?",
      requestedSchema: { type: "object", properties: { name: { type: "string", description: "Your name" } }, required: ["name"] },
    } })
  }
  if (method === "tools/call") return reply(text("hello"))
  if (asked.has(id)) {
    send({ id: asked.get(id), result: text(`answer ${JSON.stringify(result ?? error)}`) })
    return asked.delete(id)
  }
  if (id !== undefined && method) reply({})
})
