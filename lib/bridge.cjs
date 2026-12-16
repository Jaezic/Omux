// Runs on Orca's own Electron binary (ELECTRON_RUN_AS_NODE) and serves runtime RPC calls over
// stdio through the CLI's RuntimeClient, which already knows how to reach the desktop runtime and
// the paired orcad server Orca deploys on each SSH host (encrypted tunnel included).
// argv[2]: <Orca.app>/Contents/Resources/app.asar.unpacked
const path = require('node:path')
const readline = require('node:readline')
// Orca 1.4.311 moved the client to out/cli/runtime/client.js (out/cli/runtime-client.js before), and
// its environment store runs in a worker unless told to run inline, as Orca's own CLI does.
const fs = require('node:fs')
const out = path.join(process.argv[2], 'out')
const { RuntimeClient } = require(
  [path.join(out, 'cli', 'runtime', 'client.js'), path.join(out, 'cli', 'runtime-client.js')].find((f) => fs.existsSync(f))
)
try {
  require(path.join(out, 'shared', 'remote-runtime', 'host-store', 'runtime-environment-store-execution.js')).useInlineEnvironmentStoreForCli?.()
} catch {}

const clients = new Map()
function clientFor(environment) {
  const key = environment || ''
  if (!clients.has(key)) {
    clients.set(key, new RuntimeClient(undefined, 30_000, null, environment || null))
  }
  return clients.get(key)
}

const reply = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  try {
    const response = await clientFor(request.env).call(request.method, request.params)
    reply({ id: request.id, ok: true, result: response?.result ?? response })
  } catch (err) {
    reply({ id: request.id, ok: false, error: err?.message ?? String(err) })
  }
})
