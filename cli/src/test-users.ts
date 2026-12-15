// The two test users `send` and `trigger` act as. Their ids are the CLI's own, so they
// never overwrite a user the app made.
import { ChatError, type ChatServer } from "@pingspan/sdk/server";

export const ALICE = { id: "pingspan-cli-alice", name: "alice" } as const;
export const BOB = { id: "pingspan-cli-bob", name: "bob" } as const;
export type TestUser = typeof ALICE | typeof BOB;

/** The test user by its short name. */
export const testUser = (name: string): TestUser | null =>
  name === ALICE.name ? ALICE : name === BOB.name ? BOB : null;

/** Whether the user exists; null when the key's scope (send_only) may not read users. */
const exists = async (chat: ChatServer, id: string): Promise<boolean | null> => {
  try {
    await chat.users.get(id);
    return true;
  } catch (e) {
    if (e instanceof ChatError && e.code === "not_found") return false;
    if (e instanceof ChatError && e.code === "forbidden") return null;
    throw e;
  }
};

/**
 * Makes alice and bob and their conversation the first time, and finds them after.
 * Returns the conversation's id and whether the users were new.
 */
export async function ensurePair(
  chat: ChatServer,
): Promise<{ conversationId: string; created: boolean }> {
  let created = false;
  for (const u of [ALICE, BOB]) {
    const found = await exists(chat, u.id);
    if (found === true) continue;
    // Upserting the CLI's own ids is safe to repeat, also when the key can't read them.
    await chat.users.upsert({ id: u.id, name: u.name, metadata: { created_by: "pingspan-cli" } });
    if (found === false) created = true;
  }
  const conversation = await chat.conversations.create({
    type: "direct",
    members: [ALICE.id, BOB.id],
  });
  return { conversationId: conversation.id, created };
}
