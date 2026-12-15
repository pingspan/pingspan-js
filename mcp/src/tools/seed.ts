// seed_test_data: the one composite tool. It runs many SDK writes in order, so it alone
// reports progress, stops on cancellation and explains a failure part-way (ADR-0004).
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ChatError, type ChatServer } from "@pingspan/sdk/server";
import { z } from "zod";
import { fromChatError, ok } from "../result.js";
import { WRITE } from "./schemas.js";

// Sample lines for seed_test_data, written to read like a buyer asking a seller about a listing.
const SAMPLE_LINES = [
  "Hi! Is the bike still for sale?",
  "It is. Do you want to see it?",
  "Yes please. Does it come with lights?",
  "Front and back, both charged.",
  "Great. Would you take 200?",
  "220 and it's yours.",
  "Deal. Saturday morning?",
  "Saturday works. See you then!",
];

export function registerSeedTool(server: McpServer, chat: ChatServer): void {
  server.registerTool(
    "seed_test_data",
    {
      title: "Seed test users, conversations and messages",
      description:
        "Creates fresh test users, direct conversations between consecutive users, and sample messages in each. Use it to get realistic data to build or test a chat screen against. Each call creates new ids, so a failed seed's error lists what it already wrote; do not use it to update existing data. Example: {users: 4, conversations: 2, messages_per_conversation: 5}.",
      inputSchema: {
        users: z.number().int().min(2).max(5).default(2),
        conversations: z.number().int().min(1).max(5).default(1),
        messages_per_conversation: z.number().int().min(0).max(10).default(5),
      },
      outputSchema: {
        users: z.array(z.string()),
        conversations: z.array(
          z.object({ id: z.string(), members: z.array(z.string()), messages: z.number().int() }),
        ),
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    async (a, extra) => {
      const run = randomUUID().slice(0, 8);
      const users = Array.from({ length: a.users }, (_, i) => `seed-${run}-${i + 1}`);
      const confirmed = {
        users: [] as string[],
        conversations: [] as { id: string; members: string[]; messages: number }[],
      };
      const total = a.users + a.conversations * (1 + a.messages_per_conversation);
      let done = 0;
      // The write in flight: if its answer is lost, it may be stored without being confirmed.
      let attempt: Record<string, unknown> = {};
      /** Runs one write, unless the client cancelled, and reports progress when asked to. */
      const write = async <T>(what: Record<string, unknown>, call: () => Promise<T>) => {
        extra.signal.throwIfAborted();
        attempt = what;
        const result = await call();
        done++;
        const progressToken = extra._meta?.progressToken;
        if (progressToken !== undefined)
          await extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken, progress: done, total, message: `seed run ${run}` },
          });
        return result;
      };
      try {
        for (const [i, id] of users.entries()) {
          await write({ kind: "user", id }, () =>
            chat.users.upsert({ id, name: `Test user ${i + 1}` }),
          );
          confirmed.users.push(id);
        }
        for (let i = 0; i < a.conversations; i++) {
          const pair: [string, string] = [users[i % users.length], users[(i + 1) % users.length]];
          const key = `seed-${run}-${i + 1}`;
          const c = await write({ kind: "conversation", members: pair, key }, () =>
            chat.conversations.create({ type: "direct", members: pair, key }),
          );
          const seeded = { id: c.id, members: pair, messages: 0 };
          confirmed.conversations.push(seeded);
          for (let n = 0; n < a.messages_per_conversation; n++) {
            const clientMessageId = randomUUID();
            await write(
              { kind: "message", conversation_id: c.id, client_message_id: clientMessageId },
              () =>
                chat.messages.send(c.id, {
                  senderId: pair[n % 2],
                  text: SAMPLE_LINES[n % SAMPLE_LINES.length],
                  clientMessageId,
                }),
            );
            seeded.messages++;
          }
        }
        return ok(
          `Seeded ${users.length} users and ${confirmed.conversations.length} conversations with ${a.messages_per_conversation} messages each.`,
          { users, conversations: confirmed.conversations },
        );
      } catch (err) {
        // Only a refusal of every attempt means the write in flight stored nothing; a lost
        // answer, a 5xx or an unreadable success on any attempt leaves it unknown.
        const refused = !(err instanceof ChatError && err.mayHaveApplied);
        return fromChatError(err, {
          fix: `This seed stopped part-way. partial.confirmed lists the writes the API acknowledged${refused ? "" : "; partial.maybe_stored may also be stored, since its outcome is unknown"}. Calling seed_test_data again starts a fresh, separate dataset with new ids: it does not finish or remove this one. Use the confirmed data, or fix the cause and seed again.`,
          partial: { run, confirmed, maybe_stored: refused ? null : attempt },
        });
      }
    },
  );
}
