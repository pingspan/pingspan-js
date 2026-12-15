# @pingspan/mcp

The [PingSpan](https://pingspan.dev) MCP server, run on your machine over stdio with a test
key, so a coding agent can build and test a chat integration. The
[hosted server](https://pingspan.dev/docs/build-with-ai/hosted-mcp-server/) needs no
install; use this one when you would rather not sign in, such as in CI.

```sh
claude mcp add pingspan --env PINGSPAN_API_KEY=sk_test_… --env PINGSPAN_API_URL=https://api.pingspan.dev/v1 -- npx -y @pingspan/mcp
```

Needs Node 22.12 or later. It refuses live keys. Read [Run it locally](https://pingspan.dev/docs/mcp/run-locally/) and
the [tools](https://pingspan.dev/docs/mcp/tools/).

MIT licensed.
