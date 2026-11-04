/**
 * The remote MCP endpoint.
 *
 * The property that matters is the negative one: an unauthenticated
 * request must never reach a tool. A tool server that quietly degrades to
 * anonymous access is a data leak, not a convenience.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import { startHttp } from '../src/http-transport.js'

/** Minimal stand-in: these tests stop at auth, so it is never connected. */
function fakeServer() {
  const connected = []
  return { connected, connect: async (t) => connected.push(t) }
}

async function withServer(fn) {
  process.env.MCP_HTTP_PORT = '0'
  const srv = await startHttp(fakeServer)
  const { port } = srv.address()
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((r) => srv.close(r))
  }
}

test('healthz is open, and says which transport is running', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/healthz`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, transport: 'streamable-http' })
  })
})

test('no token is refused, not served anonymously', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST' })
    assert.equal(res.status, 401)
    const body = await res.json()
    assert.equal(body.error, 'unauthorized')
    // Point the client at how to fix it rather than leaving it guessing.
    assert.match(body.detail, /Account settings/)
  })
})

test('the 401 advertises how to authenticate', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST' })
    assert.match(res.headers.get('www-authenticate') || '', /^Bearer /)
  })
})

test('a bad token is refused too', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer not-a-real-token' },
    })
    // resolveUser cannot reach the community API in a unit test, and the
    // failure direction must be "deny" rather than "allow".
    assert.equal(res.status, 401)
  })
})

test('a request that fails is answered, and does not take the process down', async () => {
  // An unhandled rejection here would end this test process, as it ends the
  // real one, and with it every other client's session.
  const community = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"user_id":"alice"}')
    })
  })
  await new Promise((r) => community.listen(0, '127.0.0.1', r))
  process.env.COMMUNITY_API_URL = `http://127.0.0.1:${community.address().port}`
  process.env.MCP_HTTP_PORT = '0'
  const srv = await startHttp(() => { throw new Error('boom') })
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good' },
    })
    assert.equal(res.status, 500)
    assert.deepEqual(await res.json(), { error: 'internal_error' })
  } finally {
    delete process.env.COMMUNITY_API_URL
    await new Promise((r) => srv.close(r))
    await new Promise((r) => community.close(r))
  }
})

test('unknown paths 404 rather than falling through to the tool endpoint', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/anything-else`)
    assert.equal(res.status, 404)
  })
})
