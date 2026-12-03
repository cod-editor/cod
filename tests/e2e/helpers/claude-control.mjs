export function claudeControlResponse(subtype) {
  if (subtype !== "mcp_status")
    return { commands: [], agents: [], models: [], account: {} };
  const rawConfig = process.argv[process.argv.indexOf("--mcp-config") + 1];
  if (
    !process.argv.includes("--mcp-config") ||
    process.env.CLAUDE_FIXTURE_MCP_UNAVAILABLE === "1"
  )
    return { mcpServers: [] };
  const { command, args } = JSON.parse(rawConfig).mcpServers.cod_messenger;
  return {
    mcpServers: [
      {
        name: "cod_messenger",
        source: "dynamic",
        status: "connected",
        config: { command, args },
        tools: [{ name: "send_message" }],
      },
    ],
  };
}
