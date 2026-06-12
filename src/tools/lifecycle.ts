/**
 * Lifecycle tools: start, stop, list, attach.
 *
 * Four flavours cover the debug workflows we care about:
 *
 *   - `launch_app`      — spawn an Electron binary directly
 *   - `launch_via_npm`  — spawn through `npm run <script>`
 *                         (needed for electron-forge projects so the
 *                          forge dev-server / vite renderer hosts
 *                          come up correctly)
 *   - `attach_app`      — connect to an Electron instance the user
 *                         started themselves with the right ports
 *   - `stop_app`        — tear down a spawned process + CDP clients
 *   - `list_apps`       — enumerate tracked sessions
 */

import path from "node:path"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { closeSession, createSession, deleteSession, getSession, listSessions, setSessionStatus } from "../sessions.js"
import { findFreePort, launchElectronBinary, launchViaNpm, waitForPort } from "../electron.js"
import { openMainClient, openRendererClient, listTargets } from "../cdp.js"
import { text } from "./util.js"

const DEBUG_PORT_RANGE: [number, number] = [9222, 9999]
const INSPECT_PORT_RANGE: [number, number] = [9229, 9999]

/**
 * Resolve a relative `appPath` to absolute.  If the caller passed
 * an absolute path, leave it alone.  We don't bake in any specific
 * workspace root here — the MCP is general-purpose for Electron
 * apps; convention over configuration via the `cwd` the CLI was
 * launched in.
 */
function resolveAppPath(appPath: string): string {
    if (path.isAbsolute(appPath)) return appPath
    return path.resolve(process.cwd(), appPath)
}

async function resolvePorts(
    debugPort?: number,
    inspectPort?: number,
): Promise<{ debugPort: number; inspectPort: number }> {
    // Find free ports only for the slots the caller didn't pin.
    // This lets a caller say "I want CDP on 9222 but inspector on
    // whatever" without having to compute port availability.
    const dp = debugPort ?? (await findFreePort(DEBUG_PORT_RANGE[0], DEBUG_PORT_RANGE[1]))
    // Avoid picking the same port twice if the caller left both blank.
    const ipMin = Math.max(INSPECT_PORT_RANGE[0], dp + 1)
    const ip = inspectPort ?? (await findFreePort(ipMin, INSPECT_PORT_RANGE[1]))
    return { debugPort: dp, inspectPort: ip }
}

export function registerLifecycleTools(server: McpServer): void {
    server.registerTool(
        "launch_app",
        {
            title: "Launch Electron app (direct binary)",
            description:
                "Spawn an Electron application via the `electron` binary with " +
                "`--remote-debugging-port` and `--inspect` flags set so the MCP " +
                "can drive the renderer and main process.  Use `launch_via_npm` " +
                "instead for electron-forge projects; this tool is for apps that " +
                "don't need the forge dev-server (or for packaged test builds).",
            inputSchema: {
                appPath: z
                    .string()
                    .describe(
                        "Path to the Electron app.  May be absolute or relative " +
                        "to the MCP process's cwd.  Points at the folder that " +
                        "contains `package.json` in dev, or an unpackaged " +
                        ".app/.exe bundle in test.",
                    ),
                electronBinary: z
                    .string()
                    .optional()
                    .describe(
                        "Override the Electron executable (defaults to the " +
                        "project-local `node_modules/.bin/electron`, falling " +
                        "back to `electron` on PATH).",
                    ),
                electronArgs: z
                    .array(z.string())
                    .optional()
                    .describe("Extra args passed to Electron after the app path."),
                env: z
                    .record(z.string())
                    .optional()
                    .describe("Environment variables overlaid on the MCP process env."),
                debugPort: z
                    .number()
                    .int()
                    .optional()
                    .describe("CDP port for renderers (default: auto-pick in 9222-9999)."),
                inspectPort: z
                    .number()
                    .int()
                    .optional()
                    .describe("Node inspector port for the main process (default: auto-pick)."),
                name: z
                    .string()
                    .optional()
                    .describe("Display name for the session (defaults to appPath's basename)."),
                waitTimeoutMs: z
                    .number()
                    .int()
                    .optional()
                    .describe("How long to wait for both debug ports to become live (default 30000)."),
            },
        },
        async (args) => {
            const appPath = resolveAppPath(args.appPath)
            const { debugPort, inspectPort } = await resolvePorts(args.debugPort, args.inspectPort)

            const session = createSession({
                name: args.name ?? path.basename(appPath),
                origin: "launched",
                appPath,
                debugPort,
                inspectPort,
            })
            try {
                await launchElectronBinary(session, {
                    appPath,
                    electronBinary: args.electronBinary,
                    electronArgs: args.electronArgs,
                    env: args.env,
                    debugPort,
                    inspectPort,
                })
                await waitForPort(debugPort, args.waitTimeoutMs ?? 30_000)
                // Inspector is optional — some Electron versions take
                // longer to open it than the renderer CDP.  Don't fail
                // the whole launch on its absence; tools that need
                // it will report a clearer error.
                await waitForPort(inspectPort, 5_000).catch(() => {})
                setSessionStatus(session.id, "running")
            } catch (e) {
                setSessionStatus(session.id, "crashed")
                throw e
            }

            return text({
                id: session.id,
                name: session.name,
                pid: session.processPid,
                debugPort,
                inspectPort,
                appPath,
            })
        },
    )

    server.registerTool(
        "launch_via_npm",
        {
            title: "Launch Electron app via `npm run`",
            description:
                "Spawn an Electron application by running an npm script (typically " +
                "`start` in an electron-forge project).  Forwards " +
                "`--inspect-electron` through forge and " +
                "`--remote-debugging-port` / `--inspect` through to Electron.  " +
                "Use this for an electron-forge workspace (e.g. apps/electron) " +
                "where forge's dev server needs to come up first.",
            inputSchema: {
                cwd: z
                    .string()
                    .describe("Directory to run `npm` in.  Must contain package.json."),
                workspace: z
                    .string()
                    .optional()
                    .describe(
                        "npm --workspace target (e.g. `@scope/electron`).  " +
                        "Omit when `cwd` already points at the workspace itself.",
                    ),
                scriptName: z
                    .string()
                    .optional()
                    .describe("npm script name (default: `start`)."),
                env: z
                    .record(z.string())
                    .optional()
                    .describe("Environment variables overlaid on the MCP process env."),
                debugPort: z
                    .number()
                    .int()
                    .optional()
                    .describe("CDP port for renderers (default: auto-pick 9222-9999)."),
                inspectPort: z
                    .number()
                    .int()
                    .optional()
                    .describe("Node inspector port for main process (default: auto-pick)."),
                name: z
                    .string()
                    .optional()
                    .describe("Display name for the session."),
                waitTimeoutMs: z
                    .number()
                    .int()
                    .optional()
                    .describe(
                        "Startup timeout in ms (default 60000).  Electron-forge " +
                        "dev start is slower than a direct binary launch because " +
                        "it rebuilds the renderer first.",
                    ),
            },
        },
        async (args) => {
            const cwd = resolveAppPath(args.cwd)
            const { debugPort, inspectPort } = await resolvePorts(args.debugPort, args.inspectPort)
            const scriptName = args.scriptName ?? "start"

            const displayName = args.name
                ?? args.workspace
                ?? `${path.basename(cwd)}:${scriptName}`
            const session = createSession({
                name: displayName,
                origin: "launched",
                appPath: cwd,
                debugPort,
                inspectPort,
            })
            try {
                await launchViaNpm(session, {
                    cwd,
                    workspace: args.workspace,
                    scriptName,
                    env: args.env,
                    debugPort,
                    inspectPort,
                })
                await waitForPort(debugPort, args.waitTimeoutMs ?? 60_000)
                await waitForPort(inspectPort, 5_000).catch(() => {})
                setSessionStatus(session.id, "running")
            } catch (e) {
                setSessionStatus(session.id, "crashed")
                throw e
            }

            return text({
                id: session.id,
                name: session.name,
                pid: session.processPid,
                debugPort,
                inspectPort,
                cwd,
                workspace: args.workspace,
                scriptName,
            })
        },
    )

    server.registerTool(
        "attach_app",
        {
            title: "Attach to a running Electron app",
            description:
                "Register an already-running Electron instance as a debug " +
                "session.  The caller started the app with " +
                "`--remote-debugging-port=<debugPort>` and optionally " +
                "`--inspect=<inspectPort>`; this tool just probes those ports " +
                "and stores them so the rest of the MCP can drive the app.  " +
                "Stopping the session with `stop_app` will NOT kill the " +
                "underlying process — the caller owns its lifecycle.",
            inputSchema: {
                debugPort: z
                    .number()
                    .int()
                    .describe("CDP port the Electron renderers are listening on."),
                inspectPort: z
                    .number()
                    .int()
                    .optional()
                    .describe(
                        "Node inspector port the main process exposed via --inspect.  " +
                        "Omit if main-process debugging isn't needed.",
                    ),
                name: z
                    .string()
                    .optional()
                    .describe("Display name for the session."),
            },
        },
        async (args) => {
            // Probe first so we bail loudly on a wrong port instead
            // of storing a useless session id.
            const targets = await listTargets(args.debugPort)
            const session = createSession({
                name: args.name ?? `attached-${args.debugPort}`,
                origin: "attached",
                debugPort: args.debugPort,
                inspectPort: args.inspectPort,
            })
            setSessionStatus(session.id, "attached")

            return text({
                id: session.id,
                name: session.name,
                debugPort: args.debugPort,
                inspectPort: args.inspectPort,
                targetCount: targets.length,
                targets: targets.map((t) => ({
                    id: t.id,
                    type: t.type,
                    title: t.title,
                    url: t.url,
                })),
            })
        },
    )

    server.registerTool(
        "stop_app",
        {
            title: "Stop a debug session",
            description:
                "Close every CDP client tied to the session and, if the MCP " +
                "launched the app, kill the underlying process.  A no-op for " +
                "already-stopped sessions, so safe to call unconditionally in " +
                "cleanup flows.",
            inputSchema: {
                id: z.string().describe("Session id from `launch_app`/`list_apps`."),
                keepSession: z
                    .boolean()
                    .optional()
                    .describe(
                        "If true, don't delete the session record — its logs " +
                        "remain readable via `get_main_logs`/etc.  Defaults false.",
                    ),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            await closeSession(session, true)
            if (!args.keepSession) deleteSession(session.id)
            return text({
                id: session.id,
                status: session.status,
                deleted: !args.keepSession,
            })
        },
    )

    server.registerTool(
        "list_apps",
        {
            title: "List debug sessions",
            description:
                "Return a snapshot of every tracked session (launched + attached), " +
                "with pid, ports, status, uptime, and tracked window count.",
            inputSchema: {},
        },
        async () => {
            const out = await Promise.all(
                listSessions().map(async (s) => {
                    let windowCount: number | undefined
                    // Non-blocking count — if the target list is down
                    // (e.g. the app crashed between sessions writes)
                    // we still want to report the rest of the state.
                    if (s.debugPort) {
                        try {
                            const targets = await listTargets(s.debugPort)
                            windowCount = targets.filter((t) => t.type === "page").length
                        } catch {
                            windowCount = undefined
                        }
                    }
                    return {
                        id: s.id,
                        name: s.name,
                        origin: s.origin,
                        status: s.status,
                        pid: s.processPid,
                        debugPort: s.debugPort,
                        inspectPort: s.inspectPort,
                        startedAt: s.startedAt,
                        uptimeSec: Math.floor((Date.now() - s.startedAt) / 1000),
                        windowCount,
                        exit: s.exit,
                    }
                }),
            )
            return text(out)
        },
    )

    // `ping_inspector` isn't in the v1 spec but comes in handy during
    // debugging of the MCP itself — it's a zero-arg sanity check that
    // opens+closes the main inspector without doing anything else.
    // Kept private to this module; surfaces on demand via MCP list.
    server.registerTool(
        "ping_inspector",
        {
            title: "Sanity check main inspector for a session",
            description:
                "Open the Node inspector on the session's main process and " +
                "evaluate `process.pid`.  Returns the pid on success; use this " +
                "when `get_app_paths` times out to isolate whether the " +
                "inspector is the problem.",
            inputSchema: {
                id: z.string().describe("Session id."),
            },
        },
        async (args) => {
            const session = getSession(args.id)
            const client = await openMainClient(session)
            const res = await client.Runtime.evaluate({
                expression: "process.pid",
                returnByValue: true,
            })
            return text({
                id: session.id,
                mainPid: res.result?.value,
                rendererPort: session.debugPort,
                inspectPort: session.inspectPort,
            })
        },
    )

    // Not exposed but keeps `openRendererClient` in the import tree
    // so tree-shaking (future esbuild build) doesn't prune it; also
    // handy as an escape hatch to probe a specific target id.
    void openRendererClient
}
