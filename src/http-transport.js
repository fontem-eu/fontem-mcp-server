/**
 * Streamable HTTP transport, so users can point their own LLM client at
 * Fontem instead of Fontem hosting a model for them.
 *
 * Why this exists rather than an in-app assistant on the user's
 * subscription: no provider sells that. Anthropic prohibited subscription
 * OAuth tokens in third-party tools (2026-02-20) and blocked them
 * (2026-04-04); OpenAI's ChatGPT plans have never included API access;
 * Mistral bills Le Chat and la Plateforme separately. A third party
 * cannot spend a user's subscription.
 *
 * What a third party *can* do is be the thing the user's own first-party
 * client talks to. Their client, their subscription, their quota — and no
 * inference cost to us at all.
 *
 * Auth here is Fontem's own bearer token, authorising access to Fontem
 * data. That is entirely ours to grant, and is a different thing from the
 * provider credential we deliberately do not want to hold.
 */
import { randomUUID } from 'node:crypto'
import http from 'node:http'

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const PATH = process.env.MCP_HTTP_PATH || '/mcp'

// Each open session holds a whole McpServer in memory, and any signed-in
// user can open as many as they like. At the cap the least recently used
// one is closed; its client gets a 404 and, as the protocol requires,
// initialises again. No token can use this to lock anyone else out.
const DEFAULT_MAX_SESSIONS = 200

/**
 * Verify a Fontem token and resolve it to a user.
 *
 * Delegated to the community API rather than re-implemented: it already
 * owns sessions, and a second token verifier is a second place for the
 * rules to drift. Returns null when the token is not usable, and the
 * caller turns that into a 401 — never into anonymous access, because a
 * tool server that silently degrades to anonymous is a data leak.
 */
async function resolveUser(token, apiBase) {
  if (!token) return null
  try {
    const res = await fetch(`${apiBase}/assist/mcp-tokens/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    })
    if (!res.ok) return null
    const body = await res.json()
    return body.user_id ? body : null
  } catch {
    // Network failure resolves to "deny". A tool server that serves
    // anonymously when its auth backend is unreachable is worse than one
    // that is briefly unavailable.
    return null
  }
}

function unauthorized(res, detail) {
  res.writeHead(401, {
    'Content-Type': 'application/json',
    // Tells a compliant MCP client where to get a token instead of
    // leaving it to guess.
    'WWW-Authenticate': 'Bearer realm="fontem"',
  })
  res.end(JSON.stringify({ error: 'unauthorized', detail }))
}

function sessionNotFound(res) {
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: null,
  }))
}

/**
 * Serve MCP over HTTP.
 *
 * Takes a factory rather than a server because a server holds exactly one
 * transport: connecting a second one throws "Already connected", so every
 * session needs its own.
 */
export async function startHttp(createMcpServer) {
  const apiBase = (process.env.COMMUNITY_API_URL || 'http://fontem-community-api').replace(/\/$/, '')
  const port = Number(process.env.MCP_HTTP_PORT || 8091)
  const maxSessions = Number(process.env.MCP_MAX_SESSIONS || DEFAULT_MAX_SESSIONS)

  // Session id → { transport, userId }. In memory, so this server runs as
  // one replica. A Map iterates in insertion order and every use re-inserts,
  // so the first entry is always the least recently used.
  const sessions = new Map()

  async function openSession(req, res, userId) {
    const server = createMcpServer()
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: async (id) => {
        sessions.set(id, { transport, userId })
        if (sessions.size > maxSessions) {
          await sessions.values().next().value.transport.close()
        }
      },
    })
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId)
    }
    await server.connect(transport)
    await transport.handleRequest(req, res)
    // Anything but an initialize has been answered 400 by now, and nothing
    // can ever reach this server again.
    if (!transport.sessionId) await server.close()
  }

  async function route(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, transport: 'streamable-http' }))
      return
    }

    if (url.pathname !== PATH) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'not_found' }))
      return
    }

    const auth = req.headers.authorization || ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const user = await resolveUser(token, apiBase)
    if (!user) {
      unauthorized(res, 'A Dargle access token is required. Create one in Account settings.')
      return
    }

    const sessionId = req.headers['mcp-session-id']
    if (!sessionId) {
      await openSession(req, res, user.user_id)
      return
    }

    // A session from before a restart, and someone else's session, get the
    // same answer: start a new one. The second must not reveal that the id
    // exists, and a stream on it would carry the other user's responses.
    const session = sessions.get(sessionId)
    if (session?.userId !== user.user_id) {
      sessionNotFound(res)
      return
    }
    sessions.delete(sessionId)
    sessions.set(sessionId, session)
    await session.transport.handleRequest(req, res)
  }

  const httpServer = http.createServer((req, res) => {
    // A rejection out of a request listener is an unhandled rejection, which
    // ends the process and every other client's session with it.
    route(req, res).catch((err) => {
      process.stderr.write(`fontem mcp: request failed: ${err.stack || err}\n`)
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'internal_error' }))
    })
  })

  await new Promise((resolve) => httpServer.listen(port, '0.0.0.0', resolve))
  // stderr on purpose: stdout is the stdio transport's channel, and
  // writing to it corrupts the protocol for the other mode.
  process.stderr.write(`fontem mcp: streamable-http on :${httpServer.address().port}${PATH}\n`)
  return httpServer
}
