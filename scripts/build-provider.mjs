// Writes provider.json from provider.base.json and the files in hook/. Run after editing either.
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const root = new URL("../", import.meta.url)
const read = (path) => readFileSync(new URL(path, root), "utf8")

/**
 * Yinz reads at most 65,536 bytes, so leave out comments after the header. They must have lines of
 * their own, and no string may contain a line that looks like one.
 */
export function withoutComments(source) {
  const [header, ...rest] = source.split(/\n\n/)
  return `${header}\n\n${rest.join("\n\n").replace(/^[ \t]*(\/\/.*|\/\*\*(?:(?!\*\/)[^])*\*\/)\n/gm, "")}`
}

export function build() {
  const hook = (file) => ({
    base: "config",
    path: `opencode/plugins/yinz/${file}`,
    marker: "yinz-opencode-v2-hook",
    content: withoutComments(read(`hook/${file}`)),
  })
  return JSON.stringify({ ...JSON.parse(read("provider.base.json")), hooks: ["index.js", "tui.js"].map(hook) }, null, 2) + "\n"
}

// Node resolves symlinks in the URL only.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const json = build()
  if (Buffer.byteLength(json) > 65_536) throw new Error("provider.json exceeds 65,536 bytes")
  writeFileSync(new URL("provider.json", root), json)
}
