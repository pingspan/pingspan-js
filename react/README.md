# @pingspan/react

Headless React hooks for PingSpan chat, for web and React Native. One provider runs the
client; hooks read the state the SDK keeps and render only what changed. You bring the UI.

Install it with the SDK:

```sh
pnpm add @pingspan/react @pingspan/sdk
```

Requires React 19.1 or later (React Native 0.81 / Expo SDK 54 and later).

```tsx
import {
  PingSpanProvider,
  useMessages,
  useSendMessage,
  useTyping,
} from "@pingspan/react";

// userId is null before sign-in: the hooks are idle, and the app below never remounts.
export function App({ userId }: { userId: string | null }) {
  return (
    <PingSpanProvider userId={userId} token={() => fetchChatToken()}>
      <Chat conversationId="c_123" />
    </PingSpanProvider>
  );
}

function Chat({ conversationId }: { conversationId: string }) {
  const { status, messages, hasOlder, loadOlder } = useMessages(conversationId);
  const typing = useTyping(conversationId);
  const send = useSendMessage(conversationId);
  if (status === "error") return <p>Could not load the conversation.</p>;
  if (status !== "ready") return <p>Loading…</p>;
  return (
    <>
      {hasOlder && <button onClick={() => loadOlder()}>Older</button>}
      <ul>
        {messages.map((row) => (
          <li key={row.key}>
            {row.kind === "stored" ? row.message.text : row.local.text} ({row.status})
          </li>
        ))}
      </ul>
      {typing.length > 0 && <p>{typing.join(", ")} typing…</p>}
      <button onClick={() => void send({ text: "Hi!" }).catch(() => {})}>Send</button>
    </>
  );
}
```

- **Suspense**: `useSuspenseMessages`, `useSuspenseConversation` and `useSuspenseInbox`
  suspend until the first read shows something, or until a user arrives.
- **Selectors**: `useConversation`, `useInbox` and their `useSuspense*` twins take
  `{ select }`; a component renders again only when its selection changes. The narrow
  hooks (`useMessages`, `useTyping`, `useUnreadCount`, `usePresence`, `useConnection`)
  are fixed selections.
- **Writes**: `useSendMessage`, `useEditMessage`, `useDeleteMessage`, `useAddReaction`,
  `useRemoveReaction`, `useMarkRead`, `useMarkUnread`, `useMarkAllRead`, `useTypingSignal`, `useRetryWrite`,
  `useDiscardWrite` and `useSignOut` each return a stable function. A send shows at once
  as a `queued` row, offline too.
- **React Native**: pass the device store and the platform parts from
  `@pingspan/react-native`:

  ```tsx
  // Once, outside render. The client waits for it, and names the store's device id to
  // the socket and the push device; nothing suspends.
  const store = openSQLiteStore({ encryption: { key: keychainKey(Keychain) } });
  const plugins = [appLifecyclePlugin(), pushDevicePlugin({ source, provider: "fcm" })];

  <PingSpanProvider userId={userId} token={getToken} store={store} plugins={plugins}>
  ```
- **Your own client**: `<PingSpanProvider client={client}>` shares a `ChatClient` you run
  yourself, for tests or code outside React.

Full guide and reference: [pingspan.dev/docs/sdks/react](https://pingspan.dev/docs/sdks/react/).
