/**
 * MCP server wiring.  Creates the `McpServer` instance, registers
 * every tool, and exposes two read-only resources for session
 * overview (same data the tools expose, but addressable by URI for
 * MCP clients that prefer resource reads).
 */

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js"
import { getSession, listSessions } from "./sessions.js"
import { listTargets } from "./cdp.js"
import { registerLifecycleTools } from "./tools/lifecycle.js"
import { registerWindowTools } from "./tools/window.js"
import { registerLogTools } from "./tools/logs.js"
import { registerIpcTools } from "./tools/ipc.js"
import { registerStateTools } from "./tools/state.js"

export function buildServer(): McpServer {
    const server = new McpServer(
        {
            name: "electron-mcp",
            version: "0.1.0",
        },
        {
            capabilities: {
                tools: {},
                resources: {},
            },
        },
    )

    registerLifecycleTools(server)
    registerWindowTools(server)
    registerLogTools(server)
    registerIpcTools(server)
    registerStateTools(server)

    // ── Resources ──────────────────────────────────────────────────────
    // Both URIs below are read-only.  They present the same data a
    // tool call would produce, but addressable as a URI so clients
    // that prefer `read_resource` (e.g. a REPL-like agent UX) don't
    // have to call a tool.
    server.registerResource(
        "sessions",
        "electron://sessions",
        {
            title: "Active debug sessions",
            description: "JSON list of every session tracked by the MCP server.",
            mimeType: "application/json",
        },
        async () => {
            const out = listSessions().map((s) => ({
                id: s.id,
                name: s.name,
                origin: s.origin,
                status: s.status,
                pid: s.processPid,
                debugPort: s.debugPort,
                inspectPort: s.inspectPort,
                startedAt: s.startedAt,
                uptimeSec: Math.floor((Date.now() - s.startedAt) / 1000),
            }))
            return {
                contents: [
                    {
                        uri: "electron://sessions",
                        mimeType: "application/json",
                        text: JSON.stringify(out, null, 2),
                    },
                ],
            }
        },
    )

    server.registerResource(
        "session-detail",
        new ResourceTemplate("electron://session/{id}", { list: undefined }),
        {
            title: "Detailed session snapshot",
            description:
                "Full picture of one session: windows, recent main logs, " +
                "recent network requests, buffer sizes.",
            mimeType: "application/json",
        },
        async (uri, params) => {
            const id = String(params.id)
            const s = getSession(id)
            // Non-blocking window lookup — fail soft if the app is
            // mid-crash so the rest of the snapshot still returns.
            let windows: Array<{ id: string; type: string; title: string; url: string }> = []
            if (s.debugPort) {
                try {
                    const targets = await listTargets(s.debugPort)
                    windows = targets.map((t) => ({
                        id: t.id,
                        type: t.type,
                        title: t.title,
                        url: t.url,
                    }))
                } catch {
                    windows = []
                }
            }
            const snapshot = {
                id: s.id,
                name: s.name,
                origin: s.origin,
                status: s.status,
                pid: s.processPid,
                debugPort: s.debugPort,
                inspectPort: s.inspectPort,
                startedAt: s.startedAt,
                uptimeSec: Math.floor((Date.now() - s.startedAt) / 1000),
                windows,
                bufferSizes: {
                    main: s.buffers.main.size,
                    console: s.buffers.console.size,
                    network: s.buffers.network.size,
                    ipc: s.buffers.ipc.size,
                },
                recentMain: s.buffers.main.snapshot().slice(-50),
                recentConsole: s.buffers.console.snapshot().slice(-50),
                recentNetwork: s.buffers.network.snapshot().slice(-50),
                ipcLoggingActiveOn: Array.from(s.ipcLoggingTargets),
            }
            return {
                contents: [
                    {
                        uri: uri.href,
                        mimeType: "application/json",
                        text: JSON.stringify(snapshot, null, 2),
                    },
                ],
            }
        },
    )

    return server
}
