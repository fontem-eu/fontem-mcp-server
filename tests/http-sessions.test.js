/**
 * The real server, over real HTTP, driven by the real SDK client.
 *
 * Each test spawns `node src/index.js` the way the Deployment does, with
 * the community API, the data API and the consolidator all pointed at one
 * recording stub. Nothing in the server is faked, because the two failures
 * these tests pin were invisible to a fake: one McpServer could only ever
 * hold one transport, and any token could reach the consolidator.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url))
const USERS = { 'token-alice': 'alice', 'token-bob': 'bob' }
const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' },
  },
}

const running = []
after(async () => {
  await Promise.all(running.map((stop) => stop()))
})

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

/** Community API + data API + consolidator, recording what reaches them. */
async function startBackend() {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      if (req.url === '/assist/mcp-tokens/verify') {
        const userId = USERS[JSON.parse(body).token]
        res.writeHead(userId ? 200 : 401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(userId ? { user_id: userId } : { detail: 'Invalid token' }))
        return
      }
      seen.push(`${req.method} ${req.url}`)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"companies":[]}')
    })
  })
  const port = await listen(server)
  running.push(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return { url: `http://127.0.0.1:${port}`, seen }
}

async function freePort() {
  const probe = http.createServer()
  const port = await listen(probe)
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** Spawn the entrypoint and wait until it answers /healthz. */
async function startMcp(env = {}) {
  const backend = await startBackend()
  const port = await freePort()
  const child = spawn(process.execPath, [ENTRY], {
    env: {
      ...process.env,
      MCP_TRANSPORT: 'http',
      MCP_HTTP_PORT: String(port),
      COMMUNITY_API_URL: backend.url,
      GMR_API_URL: backend.url,
      CONSOLIDATOR_URL: backend.url,
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  const exit = { code: null, signal: null, stderr: '' }
  child.stderr.on('data', (chunk) => { exit.stderr += chunk })
  child.on('exit', (code, signal) => {
    exit.code = code
    exit.signal = signal
  })
  // SIGTERM, so the process exits cleanly and its coverage is written.
  running.push(() => new Promise((resolve) => {
    if (exit.code !== null || exit.signal) { resolve(); return }
    child.once('exit', resolve)
    child.kill('SIGTERM')
  }))

  const base = `http://127.0.0.1:${port}`
  for (let attempt = 0; ; attempt += 1) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break
    } catch (err) {
      if (attempt > 100) throw err
    }
    await new Promise((resolve) => { setTimeout(resolve, 50) })
  }
  return {
    child,
    url: `${base}/mcp`,
    backend,
    exit,
    /** Whether the process has died, with whatever it said on the way out. */
    assertAlive() {
      assert.equal(exit.code, null, `server exited:\n${exit.stderr}`)
    },
  }
}

async function connect(mcp, token) {
  const transport = new StreamableHTTPClientTransport(new URL(mcp.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  })
  const client = new Client({ name: `client-${token}`, version: '1.0.0' })
  await client.connect(transport)
  return { client, transport }
}

/** A round trip that needs the session's own server to be alive. */
async function search(client) {
  const result = await client.callTool({
    name: 'search_entities',
    arguments: { query: 'acme' },
  })
  assert.notEqual(result.isError, true)
  return result
}

function post(url, token, body, headers = {}) {
  return fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

/** Initialise over raw HTTP, for the tests that need to forge what follows. */
async function rawSession(mcp, token) {
  const res = await post(mcp.url, token, INIT)
  assert.equal(res.status, 200)
  await res.text()
  return res.headers.get('mcp-session-id')
}

const LIST_TOOLS = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }

// ── Concurrency ──────────────────────────────────────────────────

test('two clients hold sessions at the same time', async () => {
  const mcp = await startMcp()
  const [alice, bob] = await Promise.all([
    connect(mcp, 'token-alice'),
    connect(mcp, 'token-bob'),
  ])
  assert.ok(alice.transport.sessionId)
  assert.ok(bob.transport.sessionId)
  assert.notEqual(alice.transport.sessionId, bob.transport.sessionId)

  // Interleaved on purpose: each session must still be answered after the
  // other has been used.
  await Promise.all([search(alice.client), search(bob.client)])
  await search(alice.client)
  await search(bob.client)
  mcp.assertAlive()
})

test('one client leaving does not disturb the other', async () => {
  const mcp = await startMcp()
  const alice = await connect(mcp, 'token-alice')
  const bob = await connect(mcp, 'token-bob')

  await alice.transport.terminateSession()
  await search(bob.client)
  mcp.assertAlive()
})

test('a client that vanishes without saying so does not block the next', async () => {
  const mcp = await startMcp()
  await connect(mcp, 'token-alice')
  // No DELETE: this is what a laptop lid or a killed process looks like.
  const bob = await connect(mcp, 'token-bob')
  await search(bob.client)
  mcp.assertAlive()
})

test('an unknown session id is a 404, which tells the client to re-initialise', async () => {
  const mcp = await startMcp()
  await rawSession(mcp, 'token-alice')

  // What every client sends after a pod restart.
  const res = await post(mcp.url, 'token-alice', LIST_TOOLS, {
    'Mcp-Session-Id': 'gone-since-the-restart',
  })
  assert.equal(res.status, 404)
  await res.text()
  mcp.assertAlive()
})

test('a request that opens no session leaves the next client unaffected', async () => {
  const mcp = await startMcp()
  await rawSession(mcp, 'token-alice')

  const res = await fetch(mcp.url, {
    headers: { Authorization: 'Bearer token-bob', Accept: 'text/event-stream' },
  })
  assert.equal(res.status, 400)
  await res.text()

  const bob = await connect(mcp, 'token-bob')
  await search(bob.client)
  mcp.assertAlive()
})

test('a session belongs to the user who opened it', async () => {
  const mcp = await startMcp()
  const aliceSession = await rawSession(mcp, 'token-alice')
  const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' }
  const headers = {
    'Mcp-Session-Id': aliceSession,
    'Mcp-Protocol-Version': INIT.params.protocolVersion,
  }
  const ready = await post(mcp.url, 'token-alice', initialized, headers)
  assert.equal(ready.status, 202)
  await ready.text()

  const stolen = await post(mcp.url, 'token-bob', LIST_TOOLS, headers)
  assert.equal(stolen.status, 404)
  await stolen.text()

  const own = await post(mcp.url, 'token-alice', LIST_TOOLS, headers)
  assert.equal(own.status, 200)
  await own.text()
  mcp.assertAlive()
})

test('sessions are capped, and the least recently used one gives way', async () => {
  const mcp = await startMcp({ MCP_MAX_SESSIONS: '2' })
  const first = await rawSession(mcp, 'token-alice')
  const second = await rawSession(mcp, 'token-alice')
  const headers = (id) => ({
    'Mcp-Session-Id': id,
    'Mcp-Protocol-Version': INIT.params.protocolVersion,
  })

  // Use the older one, so the newer one is now the least recently used.
  const touched = await post(mcp.url, 'token-alice', LIST_TOOLS, headers(first))
  assert.equal(touched.status, 200)
  await touched.text()

  await rawSession(mcp, 'token-bob')

  const evicted = await post(mcp.url, 'token-alice', LIST_TOOLS, headers(second))
  assert.equal(evicted.status, 404)
  await evicted.text()
  const kept = await post(mcp.url, 'token-alice', LIST_TOOLS, headers(first))
  assert.equal(kept.status, 200)
  await kept.text()
  mcp.assertAlive()
})

test('SIGTERM ends the process cleanly, which PID 1 does not get by default', async () => {
  const mcp = await startMcp()
  const exited = new Promise((resolve) => { mcp.child.once('exit', (code) => resolve(code)) })
  mcp.child.kill('SIGTERM')
  assert.equal(await exited, 0)
})

// ── What a public token can reach ────────────────────────────────

const CONSOLIDATOR_TOOLS = [
  'consolidate_entity',
  'list_pending_candidates',
  'consolidator_decisions',
]

test('an ordinary token is not offered the consolidator tools', async () => {
  const mcp = await startMcp()
  const { client } = await connect(mcp, 'token-alice')
  const names = (await client.listTools()).tools.map((tool) => tool.name)

  assert.ok(names.includes('search_entities'), 'the public tools are still there')
  for (const name of CONSOLIDATOR_TOOLS) {
    assert.ok(!names.includes(name), `${name} must not be offered`)
  }
})

test('an ordinary token cannot reach the consolidator by naming the tools', async () => {
  const mcp = await startMcp()
  const { client } = await connect(mcp, 'token-alice')
  const calls = {
    consolidate_entity: { entity_type: 'Company', entity_id: 'victim' },
    list_pending_candidates: {},
    consolidator_decisions: {},
  }

  for (const [name, args] of Object.entries(calls)) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true, `${name} must be refused`)
  }
  assert.deepEqual(
    mcp.backend.seen.filter((line) => /consolidate|candidates|decisions/.test(line)),
    [],
  )
})
