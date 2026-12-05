// Shared MCP server factory used by both the stdio and GCP Functions entry points.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { tools, LOCAL_OAUTH_TOOL_NAMES } from "./tools.js";
import { GeniClient } from "./geni-client.js";
import type { OAuthConfig, TokenStore } from "./oauth.js";

export const SERVER_NAME = "geni-mcp";
export const SERVER_VERSION = "1.0.0";

export interface McpServerOptions {
  /**
   * Expose the manual OAuth tools (get_authorization_url / exchange_code).
   * Only meaningful for the single-user stdio server; the HTTP deployment
   * authenticates every request with its own Bearer token instead.
   */
  includeLocalOAuthTools?: boolean;
}

function buildManifest(list: typeof tools) {
  return list.map((t) => {
    const { $schema: _unused, ...inputSchema } = z.toJSONSchema(t.inputSchema, {
      io: "input",
      unrepresentable: "any",
    }) as Record<string, unknown>;
    return { name: t.name, description: t.description, inputSchema };
  });
}

// Pre-compute both tool manifests once at module load — they never change.
const allTools = tools;
const remoteTools = tools.filter((t) => !LOCAL_OAUTH_TOOL_NAMES.has(t.name));
const manifests = {
  all: buildManifest(allTools),
  remote: buildManifest(remoteTools),
};
const toolMaps = {
  all: new Map(allTools.map((t) => [t.name, t])),
  remote: new Map(remoteTools.map((t) => [t.name, t])),
};

export function createMcpServer(
  tokenStore: TokenStore,
  oauthConfig: OAuthConfig | null,
  options: McpServerOptions = {}
): Server {
  const client = new GeniClient(tokenStore, oauthConfig);
  const variant = options.includeLocalOAuthTools ? "all" : "remote";
  const toolManifest = manifests[variant];
  const toolMap = toolMaps[variant];

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolManifest,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = toolMap.get(request.params.name);
    if (!tool) {
      return {
        content: [{ type: "text" as const, text: `Unknown tool: ${request.params.name}` }],
        isError: true,
      };
    }
    // Validate arguments against the tool's schema before doing anything.
    // Without this, handlers received raw, unchecked input: wrong types, and
    // any extra keys were forwarded verbatim to the Geni API.
    const parsed = tool.inputSchema.safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      return {
        content: [{ type: "text" as const, text: `Invalid arguments for ${tool.name}: ${z.prettifyError(parsed.error)}` }],
        isError: true,
      };
    }
    try {
      return await tool.handler(parsed.data, {
        client,
        tokenStore,
        oauthConfig,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
        isError: true,
      };
    }
  });

  return server;
}
