# PingSpan for JavaScript and TypeScript

The source of PingSpan's npm packages. [PingSpan](https://pingspan.dev) is a chat API for
apps: 1:1 and group conversations, realtime delivery, push, files and moderation hooks,
built to be set up by developers and their coding agents.

| Package | What it is | Guide |
|---|---|---|
| [`@pingspan/sdk`](sdk) | The TypeScript SDK: `ChatServer` for your backend, `ChatClient` for browsers and apps | [TypeScript](https://pingspan.dev/docs/sdks/typescript/server/) |
| [`@pingspan/react`](react) | React hooks over the SDK's client | [React](https://pingspan.dev/docs/sdks/react/) |
| [`@pingspan/react-native`](react-native) | Offline store, app lifecycle and push devices for React Native | [React Native](https://pingspan.dev/docs/sdks/react-native/) |
| [`@pingspan/nestjs`](nestjs) | A NestJS module with webhook handlers | [NestJS](https://pingspan.dev/docs/sdks/nestjs/) |
| [`@pingspan/ai`](ai) | Adapters that stream AI SDK, OpenAI and Anthropic answers as AI replies | [AI replies](https://pingspan.dev/docs/guides/stream-ai-replies/) |
| [`@pingspan/cli`](cli) | The `pingspan` command line | [CLI](https://pingspan.dev/docs/cli/) |
| [`@pingspan/mcp`](mcp) | The MCP server for coding agents | [MCP](https://pingspan.dev/docs/build-with-ai/hosted-mcp-server/) |

`openapi/openapi.yaml` is the REST API's contract; `sdk` and `mcp` generate their types
from it.

## How this repository works

PingSpan is built in a private repository that holds the API, the realtime service and
these packages together. Each release copies the packages here as one commit, tagged
per package (`sdk-v0.9.0`, `react-v0.9.0`, …). Each tag starts the
[publish workflow](.github/workflows/publish.yml), which builds that package from the tagged
commit and publishes it to npm with trusted publishing, so every version carries a
[provenance statement](https://docs.npmjs.com/generating-provenance-statements) that links
it to the commit and run that built it. `npm audit signatures` in a project checks them.
Each package's `CHANGELOG.md` lists what changed.

```sh
pnpm install
pnpm test        # builds every package, then runs their tests
pnpm typecheck
```

Node 26 and pnpm 12, as `.tool-versions` pins them.

## Issues and pull requests

Bug reports and feature requests are welcome in
[issues](https://github.com/pingspan/pingspan-js/issues). For a fix, see
[CONTRIBUTING.md](CONTRIBUTING.md). For a security problem, see [SECURITY.md](SECURITY.md)
and do not open an issue.

## License

[MIT](LICENSE), © Octa Digital LLC.
