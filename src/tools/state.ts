/**
 * Main-process state tools.  All go through the Node inspector
 * client — the single channel that lets us evaluate expressions in
 * the Electron main process rather than a renderer.
 */

import path from "node:path"
import fs from "node:fs/promises"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { evaluateInMain } from "../cdp.js"
import { getSession } from "../sessions.js"
import { text } from "./util.js"

export function registerStateTools(server: McpServer): void {
    server.registerTool(
        "get_app_paths",
        {
            title: "Read Electron app paths + flags",
            description:
                "Returns `app.getPath(...)` for the main paths " +
                "(`userData`, `temp`, `logs`, `downloads`, `documents`, " +
                "`home`), plus `app.getAppPath()`, `app.isPackaged`, " +
                "`process.resourcesPath`, `process.execPath`, " +
                "`process.versions.electron`.  Requires the main-process " +
                "Node inspector to be attached — if not, re-launch with a " +
                "non-zero `inspectPort`.",
            inputSchema: {
                id: z.string().describe("Session id."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            // Inline the whole read so we pay one round-trip rather
            // than one per key.  Electron's `app` is available at
            // global scope inside the main-process inspector.
            const expr = `(() => {
                try {
                    const { app } = require('electron');
                    return {
                        appPath: app.getAppPath(),
                        isPackaged: app.isPackaged,
                        paths: {
                            userData: app.getPath('userData'),
                            temp: app.getPath('temp'),
                            logs: (() => { try { return app.getPath('logs'); } catch { return null; } })(),
                            downloads: (() => { try { return app.getPath('downloads'); } catch { return null; } })(),
                            documents: (() => { try { return app.getPath('documents'); } catch { return null; } })(),
                            home: app.getPath('home'),
                        },
                        process: {
                            pid: process.pid,
                            resourcesPath: process.resourcesPath,
                            execPath: process.execPath,
                            platform: process.platform,
                            arch: process.arch,
                            versions: {
                                electron: process.versions.electron,
                                chrome: process.versions.chrome,
                                node: process.versions.node,
                                v8: process.versions.v8,
                            },
                        },
                    };
                } catch (e) {
                    return { error: (e && e.message) ? e.message : String(e) };
                }
            })()`
            const value = await evaluateInMain(session, expr)
            return text(value)
        },
    )

    server.registerTool(
        "read_user_data_file",
        {
            title: "Read a file under the app's userData dir",
            description:
                "Safely read a file relative to the session's " +
                "`app.getPath('userData')` (e.g. `config.json`, " +
                "`api-logs/api.log`).  Path-traversal protected: paths are " +
                "resolved against userData and rejected if they escape it.  " +
                "Returns the text content (up to the size cap) along with " +
                "the resolved absolute path.",
            inputSchema: {
                id: z.string().describe("Session id."),
                relPath: z
                    .string()
                    .describe(
                        "Path relative to `userData`, e.g. `config.json` or " +
                        "`api-logs/2026-05-08.log`.",
                    ),
                maxBytes: z
                    .number()
                    .int()
                    .optional()
                    .describe("Read cap in bytes (default 1 MB)."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            // Fetch userData first so we can resolve safely.
            const userDataRaw = await evaluateInMain(
                session,
                `require('electron').app.getPath('userData')`,
            )
            if (typeof userDataRaw !== "string") {
                throw new Error(
                    "Could not determine userData path (got " +
                    `${typeof userDataRaw}).  Is the main inspector attached?`,
                )
            }
            const userData = userDataRaw

            // Absolute-path guard: resolve the input against userData
            // and fail if the result tries to escape.  Standard
            // path-traversal guard.
            const resolved = path.resolve(userData, args.relPath)
            const rel = path.relative(userData, resolved)
            if (rel.startsWith("..") || path.isAbsolute(rel)) {
                throw new Error(
                    `Refusing to read outside userData: ${args.relPath} resolved to ${resolved}.`,
                )
            }

            const cap = args.maxBytes ?? 1 * 1024 * 1024
            const stat = await fs.stat(resolved)
            if (!stat.isFile()) {
                throw new Error(`Not a regular file: ${resolved}`)
            }
            const handle = await fs.open(resolved, "r")
            try {
                const size = Math.min(stat.size, cap)
                const buf = Buffer.alloc(size)
                await handle.read(buf, 0, size, 0)
                return text({
                    path: resolved,
                    size: stat.size,
                    read: size,
                    truncated: stat.size > cap,
                    content: buf.toString("utf8"),
                })
            } finally {
                await handle.close()
            }
        },
    )
}
