# Notes for coding agents

- These are PingSpan's published npm packages; the API they call is described in
  `openapi/openapi.yaml` and at https://pingspan.dev/docs (agent-ready index:
  https://pingspan.dev/llms.txt).
- `sdk/` is the base: `react`, `react-native`, `nestjs`, `ai`, `cli` and `mcp` use it, and
  `pnpm -r build` builds it first.
- Don't edit `src/gen/` in `sdk` or `mcp`: run `pnpm --filter <package> generate`.
- Check a change with `pnpm test` and `pnpm typecheck` at the root.
- To use PingSpan from an agent rather than change these packages, install the MCP server:
  https://pingspan.dev/docs/build-with-ai/hosted-mcp-server/.
