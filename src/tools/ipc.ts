/**
 * IPC tools: list/invoke `window.electronAPI.*`, and manage the
 * renderer-injected logging proxy.
 *
 * Why four tools rather than one "ipc" command?  The invoke / list
 * paths are the common case — the agent wants to call an IPC
 * handler or see what's available.  The install/drain pair is a
 * second, narrower workflow: "capture IPC the app makes on its own
 * (clicks, startup sequences) for a while, then read what happened".
 * Splitting keeps each tool's input schema small.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { drainIpcEvents, evaluateInRenderer, installIpcLogger, listTargets } from "../cdp.js"
import { getSession } from "../sessions.js"
import { text } from "./util.js"

async function resolveTargetId(sessionId: string, targetId?: string): Promise<string> {
    const session = getSession(sessionId)
    if (!session.debugPort) throw new Error(`Session ${sessionId} has no debug port.`)
    const targets = await listTargets(session.debugPort)
    if (targetId) {
        const hit = targets.find((t) => t.id === targetId)
        if (!hit) throw new Error(`Target ${targetId} not found on session ${sessionId}.`)
        return hit.id
    }
    // Same devtools-page caveat as `window.ts:resolveTargetId` —
    // the detached DevTools is a page target too, but
    // `window.electronAPI` isn't exposed in that context.
    const appPage = targets.find((t) => t.type === "page" && !t.url.startsWith("devtools://"))
    const page = appPage ?? targets.find((t) => t.type === "page")
    if (!page) throw new Error(`No page targets on session ${sessionId}.`)
    return page.id
}

export function registerIpcTools(server: McpServer): void {
    server.registerTool(
        "list_electron_api_methods",
        {
            title: "List `window.electronAPI.*` methods",
            description:
                "Return the names of every method exposed on " +
                "`window.electronAPI` in the chosen renderer.  Useful to " +
                "discover IPC channels before calling `invoke_electron_api`, " +
                "or to verify a preload change actually exposed a new method.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Target id (default: first page)."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            const methods = await evaluateInRenderer(
                session,
                targetId,
                `(() => {
                    if (typeof window === 'undefined' || !window.electronAPI) return null;
                    return Object.keys(window.electronAPI).sort();
                })()`,
            )
            if (methods === null) {
                return text({ targetId, methods: [], error: "window.electronAPI not exposed" })
            }
            return text({ targetId, methods })
        },
    )

    server.registerTool(
        "invoke_electron_api",
        {
            title: "Call `window.electronAPI.<method>(...args)`",
            description:
                "Invoke any method exposed by the preload bridge.  Returns " +
                "the method's result (awaited if it's a promise).  Use to " +
                "test IPC handlers directly, e.g. " +
                "`invoke_electron_api({ method: 'dbCheckConnectivity' })` " +
                "or " +
                "`invoke_electron_api({ method: 'getConfig', args: ['theme'] })`.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Target id (default: first page)."),
                method: z.string().describe("Method name on `window.electronAPI`."),
                args: z
                    .array(z.unknown())
                    .optional()
                    .describe("Positional args.  Must be JSON-serialisable."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            const payload = JSON.stringify({ method: args.method, args: args.args ?? [] })
            // Ship the call JSON-encoded into the expression — this
            // avoids the string-concat + escaping minefield we'd hit
            // by interpolating args.method + args.args directly.
            const expr = `(async () => {
                const req = ${payload};
                if (!window.electronAPI) throw new Error('electronAPI not present');
                const fn = window.electronAPI[req.method];
                if (typeof fn !== 'function') throw new Error('Unknown method: ' + req.method);
                const out = fn.apply(window.electronAPI, req.args);
                const resolved = (out && typeof out.then === 'function') ? await out : out;
                // Deep-copy to strip any non-serialisable fields
                // before CDP returnByValue rejects the payload.
                try { return JSON.parse(JSON.stringify(resolved)); }
                catch { return String(resolved); }
            })()`
            const value = await evaluateInRenderer(session, targetId, expr, { awaitPromise: true })
            return text({ targetId, method: args.method, result: value })
        },
    )

    server.registerTool(
        "enable_ipc_logging",
        {
            title: "Enable IPC call logging in a renderer",
            description:
                "Inject a proxy over `window.electronAPI` that logs every " +
                "method call (including those triggered by user actions) " +
                "into the session's IPC ring buffer.  Idempotent — safe to " +
                "call multiple times; the installer no-ops if the proxy is " +
                "already in place.  Auto-reinstalls after " +
                "`Page.frameNavigated`.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Target id (default: first page)."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            await installIpcLogger(session, targetId)
            return text({
                targetId,
                enabled: session.ipcLoggingTargets.has(targetId),
            })
        },
    )

    server.registerTool(
        "get_ipc_log",
        {
            title: "Read captured IPC call log",
            description:
                "Drain any pending renderer-side IPC events into the " +
                "session buffer and return the matching entries.  Requires " +
                "`enable_ipc_logging` to have been called first.  Each entry " +
                "has the method name, JSON-serialised args/result, and " +
                "duration in ms.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z
                    .string()
                    .optional()
                    .describe(
                        "Only events from this target.  If omitted, drains " +
                        "and returns events from every tracked target.",
                    ),
                method: z
                    .string()
                    .optional()
                    .describe("Filter by method name (exact match)."),
                since: z
                    .number()
                    .int()
                    .optional()
                    .describe("Only events with ts > this epoch-ms value."),
                limit: z.number().int().optional().describe("Cap result count (newest first)."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            // Drain first so the return reflects freshest state.
            const targetsToDrain = args.target
                ? [args.target]
                : Array.from(session.ipcLoggingTargets)
            for (const t of targetsToDrain) {
                await drainIpcEvents(session, t).catch(() => {
                    // Renderer might have closed while we were asking;
                    // other targets are still drainable.
                })
            }
            let events = args.since !== undefined
                ? session.buffers.ipc.since(args.since, (e) => e.ts)
                : session.buffers.ipc.snapshot()
            if (args.target) events = events.filter((e) => e.targetId === args.target)
            if (args.method) events = events.filter((e) => e.method === args.method)
            if (args.limit) events = events.slice(-args.limit)
            return text({
                id: session.id,
                count: events.length,
                bufferSize: session.buffers.ipc.size,
                events,
            })
        },
    )
}
