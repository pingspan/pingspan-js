// tokens_create: a driving adapter over chat.tokens.create (ADR-0004).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ChatError, type ChatServer } from "@pingspan/sdk/server";
import { z } from "zod";
import { specNumber } from "../openapi.js";
import { fromChatError, ok } from "../result.js";
import { userId, WRITE } from "./schemas.js";

export function registerTokenTools(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "tokens_create",
    {
      title: "Mint a test user token",
      description:
        "Mints a short-lived user token (a JWT) for a test user, to try the client SDK or the WebSocket as that user. Use it when testing a chat screen; in a real app your backend mints tokens. Do not store or log the token. Example: {user_id: 'alice', ttl_seconds: 3600}.",
      inputSchema: {
        user_id: userId,
        ttl_seconds: z
          .number()
          .int()
          .min(specNumber("CreateTokenRequest", "ttl_seconds", "minimum"))
          .max(specNumber("CreateTokenRequest", "ttl_seconds", "maximum"))
          .default(specNumber("CreateTokenRequest", "ttl_seconds", "default")),
      },
      outputSchema: { token: z.string(), expires_at: z.string(), user_id: z.string() },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (a) => {
      try {
        const t = await chat.tokens.create({ userId: a.user_id, ttlSeconds: a.ttl_seconds });
        return ok(`Token for ${a.user_id}, expires ${t.expiresAt}.`, {
          token: t.token,
          expires_at: t.expiresAt,
          user_id: a.user_id,
        });
      } catch (err) {
        if (!(err instanceof ChatError && err.mayHaveApplied)) return fromChatError(err);
        return fromChatError(err, {
          fix: "No token came back, but one may have been minted. Calling tokens_create again mints another token; an earlier one stays valid until it expires, unseen by you. Check that PINGSPAN_API_URL points at the PingSpan API first.",
        });
      }
    },
  );
}
