#!/usr/bin/env node
/**
 * stdio entry point for the electron-mcp server.
 *
 * MCP clients spawn this script as a child process and talk to it
 * through stdin/stdout using the Model Context Protocol.  All log
 * output MUST go to stderr — stdout is reserved for protocol
 * messages, and a stray `console.log` will corrupt the framing.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { buildServer } from "./server.js"

async function main(): Promise<void> {
    const server = buildServer()
    const transport = new StdioServerTransport()
    await server.connect(transport)

    // stderr-only banner so MCP clients that surface server logs
    // can confirm the server booted.
    console.error(
        `[electron-mcp] ready on stdio ` +
        `(node ${process.versions.node}, pid ${process.pid})`,
    )

    // `server.connect()` doesn't block forever — `StdioServerTransport`
    // completes after the first setup round-trip.  Keep the process
    // alive by awaiting a promise that only resolves on shutdown
    // signals.  Without this the process exits immediately on some
    // platforms after the last request handler returns.
    await new Promise<void>((resolve) => {
        const shutdown = (signal: NodeJS.Signals) => {
            console.error(`[electron-mcp] received ${signal}, shutting down`)
            resolve()
        }
        process.on("SIGINT", shutdown)
        process.on("SIGTERM", shutdown)
        // Parent MCP client closing stdin is the normal exit path.
        process.stdin.on("end", () => {
            console.error("[electron-mcp] stdin closed, shutting down")
            resolve()
        })
    })

    await server.close().catch(() => {})
}

main().catch((err) => {
    console.error("[electron-mcp] fatal:", err)
    process.exit(1)
})
