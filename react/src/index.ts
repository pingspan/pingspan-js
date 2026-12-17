// @pingspan/react: headless React hooks for PingSpan chat, for web and React Native.
// One provider runs the client; hooks read the state the SDK keeps.

// The view mappers have no React in them, so they live in the SDK; blocks import them here.
export {
  type AttachmentViewState,
  type ConversationPreview,
  type ConversationView,
  type ConversationViewOptions,
  type MessageView,
  type MessageViewOptions,
  toConversationView,
  toMessageView,
  type ViewUser,
} from "@pingspan/sdk";
export { type ComposerActions, type ComposerResult, useComposer } from "./composer.js";
export { useChatClient } from "./context.js";
export {
  type MessageGroupOptions,
  type NewMessagesLine,
  useMessageGroups,
  useNewMessagesLine,
  useReadMarkers,
} from "./list.js";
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
  useAgentStatus,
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
  useMarkAllRead,
  useMarkRead,
  useMarkUnread,
  useOpenAttachment,
  useRemoveLinkPreview,
  useRemoveReaction,
  useRetryWrite,
  useSendMessage,
  useSignOut,
  useStopReply,
  useTypingSignal,
} from "./write.js";
