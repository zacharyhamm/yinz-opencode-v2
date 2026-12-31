// The only fake part of the end-to-end tests: an OpenAI-compatible model that follows a script.
import { createServer } from "node:http"

/** Holds a scripted step until the test lets it go on. */
export function gate() {
  let reach, open
  const reached = new Promise((resolve) => { reach = resolve })
  const opened = new Promise((resolve) => { open = resolve })
  return { reached, open, wait() { reach(); return opened } }
}

export const say = (text) => (reply) => reply.say(text)
export const call = (name, input) => (reply) => reply.call(name, input)
export const fail = (status, message = "mock failure") => (reply) => reply.fail(status, message)
/** Asks for a shell command, which the sandbox's permissions hold for approval. */
export const shell = (command) => call("shell", { command, description: "test command" })
/** Hands `prompt` to a subagent. */
export const subagent = (prompt, extra = {}) => call("subagent", { agent: "general", description: "worker", prompt, ...extra })
export const question = (...questions) => call("question", {
  questions: questions.map((text) => ({
    question: text, header: "Pick",
    options: [{ label: "Red", description: "the first" }, { label: "Blue", description: "the second" }],
  })),
})
/** Stream some text, hold until the gate opens, and then do `next` in the same reply. */
export const hold = (gate, next = () => {}) => async (reply) => {
  reply.say("working on it")
  await gate.wait()
  await next(reply)
}

const textOf = (content) => typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("")

export async function startModel() {
  const scripts = new Map()
  const requests = []
  const attempts = new Map()
  let serial = 0

  /** Follow `steps` when the last user message contains `key`: one step for each model call. */
  function on(key, ...steps) {
    scripts.set(key, steps)
    return key
  }

  async function answer(request, response) {
    let body = ""
    for await (const chunk of request) body += chunk
    if (!request.url.includes("chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" })
      return response.end('{"data":[]}')
    }
    const { messages, tools } = JSON.parse(body)
    const at = messages.findLastIndex((message) => message.role === "user")
    const text = at < 0 ? "" : textOf(messages[at].content)
    // The longest key wins, so that one key can be a prefix of another.
    const key = [...scripts.keys()].filter((key) => text.includes(key)).sort((a, b) => b.length - a.length)[0]
    const index = messages.slice(at + 1).filter((message) => message.role === "assistant").length
    const attempt = (attempts.get(`${key}:${index}`) ?? 0) + 1
    attempts.set(`${key}:${index}`, attempt)
    requests.push({ key, index, attempt, text, messages, tools })

    let started = false
    let calls = 0
    const chunk = (delta, finish_reason = null, extra = {}) => {
      if (!started) response.writeHead(200, { "content-type": "text/event-stream" })
      started = true
      response.write(`data: ${JSON.stringify({
        id: "mock", object: "chat.completion.chunk", created: 1, model: "m1",
        choices: [{ index: 0, delta, finish_reason }], ...extra,
      })}\n\n`)
    }
    const reply = {
      attempt,
      say: (content) => chunk({ role: "assistant", content }),
      call(name, input) {
        chunk({ role: "assistant", tool_calls: [{
          index: calls++, id: `call_${++serial}`, type: "function", function: { name, arguments: JSON.stringify(input) },
        }] })
      },
      fail(status, message) {
        response.writeHead(status, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message, type: "mock_error" } }))
      },
      cut: () => response.destroy(),
    }
    const step = key === undefined ? say("ok") : scripts.get(key)[index] ?? say("done")
    await step(reply)
    if (response.writableEnded || response.destroyed) return
    chunk({}, calls ? "tool_calls" : "stop")
    chunk({}, null, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
    response.end("data: [DONE]\n\n")
  }

  const server = createServer((request, response) => {
    response.on("error", () => {})
    answer(request, response).catch((error) => response.destroy(error))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    on, requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close() { server.close(); server.closeAllConnections() },
  }
}
