// useComposer against a real ChatClient: typing re-renders at once, and the draft comes
// back from the client's store in a new client, as after a restart.
import { ChatClient, MemoryStore } from "@pingspan/sdk";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PingSpanProvider, useComposer } from "../src/index.js";

let store: MemoryStore;

beforeEach(() => {
  store = new MemoryStore();
  // Nothing answers: the composer needs no network.
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 503 }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const newClient = () =>
  new ChatClient({ token: "user-token", userId: "me", store, apiUrl: "http://api.test/v1" });

function Box() {
  const { state, actions } = useComposer("c1");
  return (
    <div>
      <textarea
        aria-label="Message"
        value={state.text}
        onChange={(e) => actions.setText(e.target.value)}
      />
      <span>{state.canSubmit ? "can send" : "cannot send"}</span>
    </div>
  );
}

const withClient =
  (client: ChatClient) =>
  ({ children }: { children: ReactNode }) => (
    <PingSpanProvider client={client}>{children}</PingSpanProvider>
  );

test("typing shows at once and the draft comes back in a new client", async () => {
  const first = newClient();
  const { unmount } = render(<Box />, { wrapper: withClient(first) });
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "see you" } });
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("see you");
  expect(screen.getByText("can send")).toBeTruthy();
  await act(async () => first.conversation("c1").composer.flush());
  unmount();
  render(<Box />, { wrapper: withClient(newClient()) });
  await waitFor(() =>
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("see you"),
  );
});
