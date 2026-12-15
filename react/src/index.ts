// @pingspan/react: headless React hooks for PingSpan chat, for web and React Native.
// One provider runs the client; hooks read the state the SDK keeps.

export { useChatClient } from "./context.js";
export {
  type ClientPlugin,
  type ExternalClientProps,
  type OwnedClientProps,
  PingSpanProvider,
  type PingSpanProviderProps,
  type PluginInstance,
} from "./provider.js";
export {
  type LinkPreviewResult,
  type MessagesResult,
  type SelectOptions,
  useConnection,
  useConversation,
  useInbox,
  useLinkPreview,
  useMessages,
  usePresence,
  useSuspenseConversation,
  useSuspenseInbox,
  useSuspenseMessages,
  useTyping,
  useUnreadCount,
  useUnreadCounts,
} from "./read.js";
export { useAttachmentViewer } from "./view.js";
export {
  type TypingSignal,
  useAcceptRequest,
  useAddReaction,
  useCloseAttachment,
  useDeclineRequest,
  useDeleteMessage,
  useDiscardWrite,
  useEditMessage,
  useMarkRead,
  useMarkUnread,
  useOpenAttachment,
  useRemoveLinkPreview,
  useRemoveReaction,
  useRetryWrite,
  useSendMessage,
  useSignOut,
  useTypingSignal,
} from "./write.js";
