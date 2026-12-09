// Main entry point: stdio MCP server (for local use with Claude Code / Claude Desktop)
//
// Run with:
//   GENI_CLIENT_ID=xxx GENI_CLIENT_SECRET=yyy node dist/index.js
//   or:
//   GENI_ACCESS_TOKEN=xxx node dist/index.js

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { EnvTokenStore, getOAuthConfig } from "./oauth.js";

// Load geni-mcp/.env (next to package.json) if it exists. Values already set in the
// environment, e.g. in the MCP config's "env", win over the file.
const envFile = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".env");
if (existsSync(envFile)) {
  (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile?.(envFile);
}

async function main() {
  const tokenStore = new EnvTokenStore();
  const oauthConfig = getOAuthConfig();
  // Single-user local server: the manual OAuth tools are available here.
  const server = createMcpServer(tokenStore, oauthConfig, { includeLocalOAuthTools: true });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Geni MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
