/**
 * Log / network readout tools.
 *
 * These are pure readers over the ring buffers populated by
 * `electron.ts` (main-process stdout/stderr) and `cdp.ts` (console,
 * network, IPC).  Filtering / slicing happens here so the ring
 * buffers stay simple append-only structures.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { getSession } from "../sessions.js"
import { openRendererClient } from "../cdp.js"
import { text, trunc } from "./util.js"

export function registerLogTools(server: McpServer): void {
    server.registerTool(
        "get_main_logs",
        {
            title: "Read main-process stdout/stderr",
            description:
                "Returns the spawned process's captured log lines " +
                "(stdout + stderr interleaved in order of receipt).  These " +
                "typically include the app's main-process startup lines and " +
                "any backend/proxy output it prints when running packaged.",
            inputSchema: {
                id: z.string().describe("Session id."),
                lines: z
                    .number()
                    .int()
                    .optional()
                    .describe("Last N lines.  Default: all buffered (up to 5000)."),
                since: z
                    .number()
                    .int()
                    .optional()
                    .describe("Only lines with ts > this epoch-millisecond value."),
                stream: z
                    .enum(["stdout", "stderr", "both"])
                    .optional()
                    .describe("Filter by stream (default: both)."),
                grep: z
                    .string()
                    .optional()
                    .describe(
                        "Regex (JS syntax) matched against each line's text.  " +
                        "Use `^\\[API\\]` to see only bundled-API output, for example.",
                    ),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            let rows = args.since !== undefined
                ? session.buffers.main.since(args.since, (e) => e.ts)
                : session.buffers.main.snapshot()
            if (args.stream && args.stream !== "both") {
                rows = rows.filter((r) => r.stream === args.stream)
            }
            if (args.grep) {
                const re = new RegExp(args.grep)
                rows = rows.filter((r) => re.test(r.text))
            }
            if (args.lines) rows = rows.slice(-args.lines)
            return text({
                id: session.id,
                count: rows.length,
                bufferSize: session.buffers.main.size,
                lines: rows,
            })
        },
    )

    server.registerTool(
        "get_console_messages",
        {
            title: "Read renderer console messages",
            description:
                "Returns `console.*` output and unhandled exceptions from the " +
                "renderer, captured via CDP Runtime.  Use `level` to filter " +
                "(e.g. `error` to see regressions without the React dev-mode " +
                "info spam).",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z
                    .string()
                    .optional()
                    .describe("Only messages from this target id (default: all targets)."),
                level: z
                    .enum(["log", "info", "warn", "error", "debug", "trace", "dir"])
                    .optional()
                    .describe("Filter by console level."),
                since: z
                    .number()
                    .int()
                    .optional()
                    .describe("Only messages with ts > this epoch-ms value."),
                grep: z.string().optional().describe("Regex (JS syntax) against each message text."),
                limit: z.number().int().optional().describe("Cap result count (newest first)."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            let msgs = args.since !== undefined
                ? session.buffers.console.since(args.since, (e) => e.ts)
                : session.buffers.console.snapshot()
            if (args.target) msgs = msgs.filter((m) => m.targetId === args.target)
            if (args.level) msgs = msgs.filter((m) => m.level === args.level)
            if (args.grep) {
                const re = new RegExp(args.grep)
                msgs = msgs.filter((m) => re.test(m.text))
            }
            if (args.limit) msgs = msgs.slice(-args.limit)
            // Truncate long text to keep the transport sane — consumers
            // can always get_console_messages again with a tighter
            // grep if they need the full payload.
            const out = msgs.map((m) => ({ ...m, text: trunc(m.text) }))
            return text({
                id: session.id,
                count: out.length,
                bufferSize: session.buffers.console.size,
                messages: out,
            })
        },
    )

    server.registerTool(
        "get_network_requests",
        {
            title: "Read renderer network activity",
            description:
                "Returns captured CDP Network events (request / response / " +
                "finished / failed).  For a page load, multiple entries will " +
                "share the same `requestId` — join them on that field to see " +
                "the full request lifecycle.  Default filter omits static " +
                "assets so only XHR/fetch-style calls (e.g. API requests) " +
                "surface; pass `resourceType` to override.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Only from this target."),
                urlContains: z
                    .string()
                    .optional()
                    .describe(
                        "Substring the URL must contain.  E.g. try `/api/` " +
                        "to see only backend API calls.",
                    ),
                resourceType: z
                    .string()
                    .optional()
                    .describe("Only events with this CDP `Network.ResourceType` (e.g. `XHR`, `Fetch`, `Document`)."),
                status: z
                    .number()
                    .int()
                    .optional()
                    .describe("Only responses with this HTTP status.  Implies kind=response."),
                kind: z
                    .enum(["request", "response", "finished", "failed"])
                    .optional()
                    .describe("Only this CDP lifecycle stage."),
                since: z
                    .number()
                    .int()
                    .optional()
                    .describe("Only events with ts > this epoch-ms value."),
                includeStatic: z
                    .boolean()
                    .optional()
                    .describe(
                        "If true, keep static assets (Document/Stylesheet/" +
                        "Image/Font/Media/Script).  Default false.",
                    ),
                limit: z.number().int().optional().describe("Cap result count (newest first)."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            let events = args.since !== undefined
                ? session.buffers.network.since(args.since, (e) => e.ts)
                : session.buffers.network.snapshot()
            if (args.target) events = events.filter((e) => e.targetId === args.target)
            if (args.urlContains) events = events.filter((e) => e.url.includes(args.urlContains!))
            if (args.resourceType) events = events.filter((e) => e.resourceType === args.resourceType)
            if (args.status !== undefined) {
                events = events.filter((e) => e.status === args.status)
            }
            if (args.kind) events = events.filter((e) => e.kind === args.kind)
            if (!args.includeStatic) {
                // Chromium's canonical set of asset-type strings.  Keep
                // a small-ish allowlist rather than a denylist so new
                // types default to "visible" instead of "hidden".
                const drop = new Set([
                    "Document",
                    "Stylesheet",
                    "Image",
                    "Font",
                    "Media",
                    "Script",
                    "Manifest",
                    "TextTrack",
                ])
                events = events.filter((e) => !e.resourceType || !drop.has(e.resourceType))
            }
            if (args.limit) events = events.slice(-args.limit)
            return text({
                id: session.id,
                count: events.length,
                bufferSize: session.buffers.network.size,
                events,
            })
        },
    )

    server.registerTool(
        "clear_logs",
        {
            title: "Clear one or more log buffers",
            description:
                "Wipe session ring buffers — useful to set a zero point " +
                "before driving an action.  Omit `kinds` to clear everything.",
            inputSchema: {
                id: z.string().describe("Session id."),
                kinds: z
                    .array(z.enum(["main", "console", "network", "ipc"]))
                    .optional()
                    .describe("Buffers to clear.  Default: all."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            const kinds = args.kinds ?? (["main", "console", "network", "ipc"] as const)
            for (const k of kinds) session.buffers[k].clear()
            return text({ id: session.id, cleared: kinds })
        },
    )

    // Needed to keep the import used during reload-injection even
    // if no lifecycle code references it directly from this file.
    void openRendererClient
}
