/**
 * Spawn / attach helpers for Electron debug sessions.
 *
 * Two spawn modes:
 *
 *   - `launchElectronBinary` — invokes the `electron` executable
 *     directly with `--remote-debugging-port` / `--inspect`.  Best
 *     for packaged-but-unfused test builds, prototypes, and any
 *     Electron app that doesn't go through forge.
 *   - `launchViaNpm` — shells out to `npm run <script>` inside a
 *     workspace, typically an electron-forge app + `start`.  Adds the
 *     necessary `--inspect-electron` forge flag and the trailing
 *     `-- --` hop required to smuggle `--remote-debugging-port` all
 *     the way down to the underlying Electron process.
 *
 * Both modes wire stdout/stderr into the session's main ring
 * buffer so `get_main_logs` can read them afterwards, and they wait
 * for both debug ports to be accepting TCP connections before
 * reporting success — so the first CDP call after `launch_*` never
 * races the inspector startup.
 */

import type { ChildProcess, SpawnOptions } from "node:child_process"
import { spawn } from "node:child_process"
import net from "node:net"
import path from "node:path"
import fs from "node:fs"
import type { Session } from "./types.js"
import { setSessionStatus } from "./sessions.js"

/**
 * Wait for a local TCP port to accept a connection.
 *
 * Used after `spawn` to gate the return of `launch_*` on the debug
 * port(s) actually being ready — Electron opens the inspector a
 * couple of hundred ms after start, so calling CDP too eagerly
 * causes `ECONNREFUSED` flakes.  Retries every 250ms until the
 * timeout elapses.
 */
export async function waitForPort(port: number, timeoutMs = 30_000): Promise<void> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
        const ok = await new Promise<boolean>((resolve) => {
            const sock = net.connect(port, "127.0.0.1")
            sock.once("connect", () => { sock.destroy(); resolve(true) })
            sock.once("error", () => { sock.destroy(); resolve(false) })
        })
        if (ok) return
        await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error(`Timed out waiting for port ${port} after ${timeoutMs}ms`)
}

/**
 * Pick a usable port in a range.  We don't just call `net.listen(0)`
 * because the resulting port is closed again immediately and
 * Electron's own bind may race with another process in the
 * intervening window.  Instead we probe each candidate: the one
 * where `connect` fails with ECONNREFUSED is free to use.
 */
export async function findFreePort(min: number, max: number): Promise<number> {
    for (let port = min; port <= max; port++) {
        const free = await new Promise<boolean>((resolve) => {
            const sock = net.connect(port, "127.0.0.1")
            sock.once("connect", () => { sock.destroy(); resolve(false) })
            sock.once("error", () => { sock.destroy(); resolve(true) })
        })
        if (free) return port
    }
    throw new Error(`No free port in range [${min}, ${max}]`)
}

export interface LaunchBinaryArgs {
    /** Absolute path to the Electron app to launch (the folder
     *  containing `package.json`, OR an already-built .app). */
    appPath: string
    /** Override the Electron binary.  Default: search for
     *  `<appPath>/node_modules/.bin/electron`, falling back to PATH. */
    electronBinary?: string
    /** Extra args forwarded to Electron (and on to the app). */
    electronArgs?: string[]
    /** Environment overlay. */
    env?: Record<string, string>
    /** CDP port for renderers. */
    debugPort: number
    /** Node inspector port for the main process. */
    inspectPort: number
}

export function resolveElectronBinary(appPath: string): string {
    // Prefer the project-local electron install so versioning
    // matches what the app ships with.  Falls back to PATH which
    // covers the `npx electron` and globally-installed cases.
    const local = process.platform === "win32"
        ? path.join(appPath, "node_modules", ".bin", "electron.cmd")
        : path.join(appPath, "node_modules", ".bin", "electron")
    if (fs.existsSync(local)) return local

    // Monorepo case: workspace hoists `electron` to the root
    // `node_modules`.  Walk up one level and try again.
    const parent = path.dirname(appPath)
    const hoisted = process.platform === "win32"
        ? path.join(parent, "node_modules", ".bin", "electron.cmd")
        : path.join(parent, "node_modules", ".bin", "electron")
    if (fs.existsSync(hoisted)) return hoisted

    // Walk one more level up (e.g. <repo>/apps/electron → <repo>)
    const grandparent = path.dirname(parent)
    const grand = process.platform === "win32"
        ? path.join(grandparent, "node_modules", ".bin", "electron.cmd")
        : path.join(grandparent, "node_modules", ".bin", "electron")
    if (fs.existsSync(grand)) return grand

    return "electron"
}

export async function launchElectronBinary(session: Session, args: LaunchBinaryArgs): Promise<ChildProcess> {
    const bin = args.electronBinary ?? resolveElectronBinary(args.appPath)
    const flags = [
        `--remote-debugging-port=${args.debugPort}`,
        `--inspect=${args.inspectPort}`,
        args.appPath,
        ...(args.electronArgs ?? []),
    ]
    return spawnAndWire(session, bin, flags, {
        cwd: args.appPath,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", ...(args.env ?? {}) },
    })
}

export interface LaunchViaNpmArgs {
    /** Workspace folder (npm workspace root OR a specific workspace). */
    cwd: string
    /** `--workspace` argument to npm.  Defaults to undefined; use
     *  this when `cwd` is a monorepo root and you need to target a
     *  single workspace (e.g. `@scope/electron`). */
    workspace?: string
    /** npm script to run (defaults to `start`). */
    scriptName: string
    /** Environment overlay. */
    env?: Record<string, string>
    /** CDP port for renderers. */
    debugPort: number
    /** Node inspector port for the main process. */
    inspectPort: number
}

export async function launchViaNpm(session: Session, args: LaunchViaNpmArgs): Promise<ChildProcess> {
    // Forge's `start` command supports `--inspect-electron` natively
    // (triggers the main-process inspector) and propagates anything
    // after `--` to Electron.  We have to hop twice — once through
    // npm and once through forge — hence the two `--` separators.
    //
    //   npm run start  --  --inspect-electron  --  --remote-debugging-port=<N>
    //              │              │                        │
    //              │              │                        └ Electron flag
    //              │              └ forge flag
    //              └ npm-to-script boundary
    //
    // We also pass `--inspect=<port>` ourselves because forge's
    // `--inspect-electron` uses the default 5858 port, which a) is
    // non-deterministic when other processes use it and b) is a
    // different protocol version.  `--inspect=<N>` forces a modern
    // Node inspector on the port we picked.
    const npmArgs = [
        "run",
    ]
    if (args.workspace) {
        npmArgs.push("--workspace", args.workspace)
    }
    npmArgs.push(args.scriptName)
    npmArgs.push("--") // npm-to-script boundary
    npmArgs.push("--inspect-electron")
    npmArgs.push("--") // forge-to-electron boundary
    npmArgs.push(`--remote-debugging-port=${args.debugPort}`)
    npmArgs.push(`--inspect=${args.inspectPort}`)

    return spawnAndWire(session, "npm", npmArgs, {
        cwd: args.cwd,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1", ...(args.env ?? {}) },
        // `shell: true` lets us invoke `npm` without worrying about
        // `.cmd` vs bare `npm` across platforms.  Arg list is built
        // from controlled values so shell-injection isn't a worry.
        shell: true,
    })
}

/**
 * Shared between the two launch paths: actually spawn, hook log
 * streams into the session buffer, install exit/error handlers, and
 * store the handle on the session.
 */
function spawnAndWire(
    session: Session,
    command: string,
    spawnArgs: string[],
    options: SpawnOptions,
): ChildProcess {
    // Keep stdin as an open pipe we never close.  Important for
    // `electron-forge start`, which interprets an EOF on its stdin
    // as "the interactive `rs` REPL session ended" and shuts down
    // the spawned Electron right after "Launched Electron app".
    // An empty pipe with no writes is enough — forge treats it as
    // "no input yet", not "session ended".
    const proc = spawn(command, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        ...options,
    })

    proc.stdout?.on("data", (data: Buffer) => {
        // Preserve original line breaks so log parsers in the agent
        // don't have to reconstruct lines from stream chunks.
        const text = data.toString("utf8")
        for (const line of splitLines(text)) {
            session.buffers.main.push({ ts: Date.now(), stream: "stdout", text: line })
        }
    })
    proc.stderr?.on("data", (data: Buffer) => {
        const text = data.toString("utf8")
        for (const line of splitLines(text)) {
            session.buffers.main.push({ ts: Date.now(), stream: "stderr", text: line })
        }
    })
    proc.on("exit", (code, signal) => {
        session.exit = { code, signal, at: Date.now() }
        setSessionStatus(
            session.id,
            code === 0 || signal === "SIGTERM" ? "stopped" : "crashed",
        )
    })
    proc.on("error", (err) => {
        session.buffers.main.push({
            ts: Date.now(),
            stream: "stderr",
            text: `[mcp-electron] spawn error: ${err.message}`,
        })
    })

    session.process = proc
    session.processPid = proc.pid ?? undefined
    return proc
}

/**
 * Split a chunk into lines without losing trailing non-newline
 * content.  Used so ring buffer entries line up with the original
 * `console.log` boundaries from the spawned process.
 */
function splitLines(text: string): string[] {
    if (!text) return []
    // Split on any of \r\n, \n, \r (Windows + Unix + old-Mac logs).
    // Filter out the empty element trailing every clean newline.
    return text.split(/\r?\n|\r/).filter((l, i, arr) => !(i === arr.length - 1 && l === ""))
}
