/**
 * Window-level tools: enumerate renderer targets, evaluate JS in
 * them, navigate them, and screenshot them.
 *
 * All four route through the CDP renderer client cache on the
 * session — opening a target on first use and reusing afterwards.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { evaluateInRenderer, listTargets, openRendererClient } from "../cdp.js"
import { getSession } from "../sessions.js"
import { text } from "./util.js"

/**
 * Resolve the `target` argument most tools take.  When the caller
 * omits it, default to the first `page`-type target — that's the
 * main BrowserWindow for every real-world Electron app.
 *
 * We always re-fetch the target list on resolve (rather than
 * caching) because windows come and go during a session
 * (standalone-window popouts, file-dialog auxiliary
 * windows elsewhere) and stale cache entries would be confusing.
 */
async function resolveTargetId(sessionId: string, targetId?: string): Promise<string> {
    const session = getSession(sessionId)
    if (!session.debugPort) {
        throw new Error(`Session ${sessionId} has no debug port.`)
    }
    const targets = await listTargets(session.debugPort)
    if (targetId) {
        const found = targets.find((t) => t.id === targetId)
        if (!found) {
            throw new Error(
                `Target ${targetId} not in live target list for session ${sessionId}.  ` +
                `Available: ${targets.map((t) => t.id).join(", ")}`,
            )
        }
        return found.id
    }
    // Prefer a real app window — Electron's detached DevTools
    // opens as an additional `page` target with a `devtools://` URL,
    // which is not what the caller wants to drive.  Fall back to
    // any page if no non-devtools page exists (e.g. during boot).
    const appPage = targets.find((t) => t.type === "page" && !t.url.startsWith("devtools://"))
    const page = appPage ?? targets.find((t) => t.type === "page")
    if (!page) {
        throw new Error(
            `No page targets available on session ${sessionId}.  ` +
            `Available types: ${[...new Set(targets.map((t) => t.type))].join(", ")}`,
        )
    }
    return page.id
}

export function registerWindowTools(server: McpServer): void {
    server.registerTool(
        "list_windows",
        {
            title: "List CDP targets (BrowserWindows, webviews, workers)",
            description:
                "Enumerate every CDP target exposed by the session's renderer " +
                "debug port.  `type: \"page\"` entries correspond to " +
                "BrowserWindows; pass their `id` to `evaluate`, `navigate`, " +
                "or `screenshot`.  Service/shared workers are included for " +
                "completeness.",
            inputSchema: {
                id: z.string().describe("Session id."),
                includeWorkers: z
                    .boolean()
                    .optional()
                    .describe(
                        "If true, include service_worker / shared_worker / " +
                        "other targets.  Default false — only pages and webviews.",
                    ),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            if (!session.debugPort) {
                throw new Error(`Session ${args.id} has no debug port.`)
            }
            const all = await listTargets(session.debugPort)
            const filtered = args.includeWorkers
                ? all
                : all.filter((t) => t.type === "page" || t.type === "webview")
            return text(
                filtered.map((t) => ({
                    id: t.id,
                    type: t.type,
                    title: t.title,
                    url: t.url,
                    attached: t.attached ?? false,
                })),
            )
        },
    )

    server.registerTool(
        "evaluate",
        {
            title: "Evaluate JS in a renderer",
            description:
                "Run `expression` in the target renderer's main JS world via " +
                "CDP Runtime.evaluate and return the result by value.  " +
                "Equivalent to typing the expression in the renderer's " +
                "DevTools console.  Use this for DOM inspection " +
                "(`document.title`), state reads " +
                "(`localStorage.getItem('theme')`), and any " +
                "automation beyond what the `click`/`type` convenience " +
                "tools cover.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z
                    .string()
                    .optional()
                    .describe("Target id from `list_windows`.  Default: first page."),
                expression: z
                    .string()
                    .describe(
                        "JavaScript expression to evaluate.  Wrap statements " +
                        "in an IIFE: `(() => { ... })()`.",
                    ),
                awaitPromise: z
                    .boolean()
                    .optional()
                    .describe("Await the promise result (default true)."),
                returnByValue: z
                    .boolean()
                    .optional()
                    .describe("Return the value by JSON-serialising it (default true)."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            const value = await evaluateInRenderer(session, targetId, args.expression, {
                awaitPromise: args.awaitPromise,
                returnByValue: args.returnByValue,
            })
            return text({ targetId, value })
        },
    )

    server.registerTool(
        "navigate",
        {
            title: "Navigate a renderer to a URL",
            description:
                "Call `Page.navigate` on the target renderer.  Useful for " +
                "driving the Electron app into a specific view without " +
                "scripting a button click (`file://` for packaged builds, " +
                "`http://localhost:5173/...` for dev).  Waits for the " +
                "frame's `loadEventFired` before returning.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Target id from `list_windows`."),
                url: z.string().describe("Destination URL."),
                waitLoadTimeoutMs: z
                    .number()
                    .int()
                    .optional()
                    .describe("How long to wait for load (default 15000).  Set 0 to skip waiting."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            const client = await openRendererClient(session, targetId)
            const navPromise = client.Page.navigate({ url: args.url })
            const timeout = args.waitLoadTimeoutMs ?? 15_000

            let loadedAt: number | undefined
            if (timeout > 0) {
                loadedAt = await new Promise<number>((resolve) => {
                    const t = setTimeout(() => resolve(Date.now()), timeout)
                    client.Page.loadEventFired(() => {
                        clearTimeout(t)
                        resolve(Date.now())
                    })
                })
            }
            const nav = await navPromise
            return text({ targetId, frameId: nav.frameId, url: args.url, loadedAt })
        },
    )

    server.registerTool(
        "screenshot",
        {
            title: "Capture a screenshot of a renderer",
            description:
                "Grab a PNG (or JPEG) of the target renderer via " +
                "`Page.captureScreenshot`.  Returns base64.  Large payloads " +
                "— encode sparingly and prefer `fullPage: false` (the " +
                "default) for quick-look snapshots.",
            inputSchema: {
                id: z.string().describe("Session id."),
                target: z.string().optional().describe("Target id from `list_windows`."),
                format: z
                    .enum(["png", "jpeg"])
                    .optional()
                    .describe("Image format (default: png)."),
                quality: z
                    .number()
                    .int()
                    .min(0)
                    .max(100)
                    .optional()
                    .describe("JPEG quality 0-100 (ignored for png)."),
                fullPage: z
                    .boolean()
                    .optional()
                    .describe("Capture beyond viewport via full-page mode."),
            },
        },
        async (args) => {
            const targetId = await resolveTargetId(args.id, args.target)
            const session = getSession(args.id)
            const client = await openRendererClient(session, targetId)
            const shot = await client.Page.captureScreenshot({
                format: args.format ?? "png",
                quality: args.format === "jpeg" ? (args.quality ?? 85) : undefined,
                captureBeyondViewport: args.fullPage ?? false,
            })
            // base64 is returned in `data`.  Sizes: ~200KB for a
            // 1280x800 png screenshot, comfortably within MCP's
            // transport budget.
            return text({
                targetId,
                format: args.format ?? "png",
                data: shot.data,
                bytes: Math.floor(shot.data.length * 0.75), // ~base64 → raw size
            })
        },
    )
}
