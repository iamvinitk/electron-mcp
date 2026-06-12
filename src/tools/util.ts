/**
 * Tiny helpers shared across every tool module.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"

/**
 * Wrap a JSON payload in the MCP `CallToolResult` shape expected by
 * `registerTool`.  Every tool in this server returns a single
 * `type: "text"` entry with a JSON-stringified body — that's what
 * `mcp_call_tool` surfaces to the agent, and keeping the shape
 * consistent means the agent can parse with a single `JSON.parse`
 * regardless of which tool it called.
 */
export function text(payload: unknown): CallToolResult {
    return {
        content: [
            {
                type: "text",
                text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
            },
        ],
    }
}

/**
 * Truncate a string to `maxLen` chars, appending an ellipsis marker
 * with the original length so diagnostics stay honest about what
 * got dropped.  Used in log / network serialisation so one
 * megabyte-long request body doesn't blow out the MCP transport.
 */
export function trunc(s: string | undefined, maxLen = 2000): string | undefined {
    if (s === undefined) return undefined
    if (s.length <= maxLen) return s
    return `${s.slice(0, maxLen)}…[truncated ${s.length - maxLen} chars]`
}
