#!/usr/bin/env node
/**
 * Entrypoint: same tools, two transports.
 *
 *   stdio — a local client spawns this as a subprocess. How it has always
 *           run, and how claude-proxy used it.
 *   http  — Streamable HTTP, so a user can point their OWN client (Claude
 *           Desktop, Claude Code, ChatGPT) at Fontem and have their
 *           subscription pay for the inference.
 *
 * The second exists because the alternative does not: Anthropic prohibited
 * subscription OAuth in third-party tools (2026-02-20) and blocked it
 * (2026-04-04), and OpenAI never offered API access on a ChatGPT plan. A
 * third party cannot spend a user's subscription — but a user's
 * first-party client can call a third party's tools. So we expose the
 * tools instead of embedding a model.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { startHttp } from './http-transport.js'
import { createMcpServer } from './server.js'

if ((process.env.MCP_TRANSPORT || 'stdio').toLowerCase() === 'http') {
  // In a container this process is PID 1, and the kernel gives PID 1 no
  // default action for SIGTERM: without this a node drain waits out the
  // whole grace period and then kills it anyway.
  process.on('SIGTERM', () => process.exit(0))
  await startHttp(createMcpServer)
} else {
  await createMcpServer().connect(new StdioServerTransport())
}
