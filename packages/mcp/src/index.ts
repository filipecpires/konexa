import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { IpcClient } from "@konexa/node";
import { createKonexaMcpServer } from "./server.ts";

export * from "./server.ts";

/** `konexa mcp`: servidor MCP via stdio conectado ao daemon local. */
export async function runStdioMcp(home: string): Promise<void> {
  const client = await IpcClient.connect(home);
  const server = createKonexaMcpServer(client);
  await server.connect(new StdioServerTransport());
}
