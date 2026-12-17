# Changelog

## 0.10.0 (2026-12-17)


### ⚠ BREAKING CHANGES

* **sdk:** stream AI replies into handle.state on devices
* **api:** send custom messages with their content in metadata

### Features

* **api:** add user kind for agent users
* **api:** keep message versions on the Pro plan and up
* **api:** list streaming replies and count an agent's replies
* **api:** send custom messages with their content in metadata
* **api:** start, stream, finish and stop agent replies over REST
* **core:** keep a deleted message's files for reports
* **core:** mark every conversation read in one request
* **core:** report a deleted message from its kept versions
* **core:** send attachment.held when a kept media file's end changes
* **core:** store and render a message's custom type
* **core:** sync and stop agent replies over the socket
* **sdk:** add the conversation composer with drafts kept in the store
* **sdk:** add toConversationView for conversation list rows
* **sdk:** free conversation handles with release() and retain()
* **sdk:** group messages, the new messages line and seen marks
* **sdk:** mark every conversation read from the device, shown at once
* **sdk:** stream AI replies from the server with chat.ai.reply
* **sdk:** stream AI replies into handle.state on devices
* **ui:** show photos and view-once files full screen in the chat thread
* **ui:** show who is typing and streaming AI replies in the chat thread


### Bug Fixes

* **api:** create a user only when the id is free with If-None-Match
* **sdk:** end a deferred write's backoff when the socket closes
* **sdk:** find half-open sockets and make connect() idempotent
* **sdk:** harden the server SDK, webhook verification and HTTP retries
* **sdk:** keep a throwing listener from stopping the client
* **sdk:** stop timers and requests on disconnect and sign-out
* **sdk:** sync engine, inbox and write queue audit findings


### Performance Improvements

* **sdk:** batch bulk inbox mark updates and skip no-op notifications
* **sdk:** batch page persistence inside ConversationHandle sync loops
* **sdk:** catch up on-screen conversations first after a reconnect
* **sdk:** coalesce followPresence on #state and precompute sort keys

## 0.9.0 (2026-12-15)


### Features

* **api:** add closeAttachment to end a view-once window early
* **core:** let a member close their view-once window early
* **sdk:** close a view-once window and show what the user may open

## 0.8.2 (2026-12-15)


### Build System

* **repo:** drop internal references from the public copy

## 0.8.1 (2026-12-15)


### Build System

* **repo:** publish the npm packages from the public mirror

## 0.8.0 (2026-12-14)


### ⚠ BREAKING CHANGES

* **api:** background sync from message pushes and on a schedule
* **sdk:** queue photos and files with their send, upload at replay
* **sdk:** queue mute, hide, notify mode, accept and decline offline

### Features

* **api:** background sync from message pushes and on a schedule
* **core:** ask the pre-delete hook before releasing view-once files
* **core:** pre-delete hook for message, conversation and user deletes
* **sdk:** keep the inbox and unread totals on the device
* **sdk:** pre-delete hook handler, hook config and NestJS decorator
* **sdk:** queue mute, hide, notify mode, accept and decline offline
* **sdk:** queue photos and files with their send, upload at replay
* **sdk:** queue reads and unread marks, shown at once in the inbox
* **sdk:** show a message deleted at once in handle.state
* **sdk:** show an edit of a stored message at once in handle.state
* **sdk:** show your own sends, edits and deletes in the inbox at once


### Bug Fixes

* **sdk:** keep a failed send where it was sent in handle.state

## 0.7.0 (2026-12-13)


### Features

* **api:** attach Cloudflare Images and Stream files by reference
* **api:** let each environment set how long attachment links last
* **api:** mark media service files ready after sending them
* **api:** turn on view-once media and document it with diagrams
* **core:** check media service keys with a test file on save
* **core:** close view-once files and release them after reports
* **core:** look up whether a message still uses a media file
* **core:** register media service files to their uploaders
* **core:** send attachment.released when we stop naming your files
* **core:** send media service files while they still process
* **core:** serve Cloudflare Images links from your own domain
* **core:** sign named sizes of Cloudflare Images files
* **core:** withhold view-policy files and open them a window at a time


### Bug Fixes

* **core:** cap sessions per user and connects per environment
* **core:** run job bodies on the background pool, bounded and redacted

## 0.6.0 (2026-12-12)


### Features

* **api:** quote a reply's parent message at any age
* **api:** read the window around a message in listMessages
* **sdk:** jump to a message, and read one message by id
* **sdk:** show a reply's quote at any age, kept current

## 0.5.1 (2026-12-12)


### Bug Fixes

* **core:** answer 404 to a test push whose user is erased mid-push

## 0.5.0 (2026-12-12)


### Features

* **react:** keep the app mounted across users, store waits in client
* **sdk:** show reactions at once from the write queue

## 0.4.0 (2026-12-12)


### Features

* **api:** cap test messages at 25,000 per organization a month
* **api:** pause sends within 10 seconds of the monthly limit


### Bug Fixes

* **api:** resume sends as soon as the limit or plan is raised
* **core:** erase a user from other members' report copies
* **core:** keep a group left with no members until the server deletes it
* **core:** keep slow buckets from holding preview decode slots
* **core:** remove an erased user's push.failed events
* **core:** take an erased user out of their groups' webhook events

## 0.3.0 (2026-12-11)


### Build System

* **repo:** add npm keywords and release every package as 0.3.0

## 0.2.0 (2026-12-11)


### ⚠ BREAKING CHANGES

* **sdk:** upload managed files and renew their links
* **sdk:** queue every write in the store and replay it in order
* **repo:** the SDK's `Message` gains the required `deletedAt`, and `WebhookEvent` gains `MessageDeletedEvent`, so code that builds messages or narrows webhook events must handle them.
* **repo:** the SDK's `BeforeSendEvent.message.text` is `string | null` and `type` is `"text" | "attachment"`, so a hook handler must handle a message with attachments only.

### Features

* **api:** accept Idempotency-Key on the Edge API's own writes
* **api:** add organization members, roles and invitations
* **api:** bill storage above a paid plan on the month's average
* **api:** cap a managed file's size per environment
* **api:** cap webhook endpoints per environment by plan
* **api:** change an active subscription's plan or payment interval
* **api:** configure push providers and templates
* **api:** connect a GitHub or Google account to the signed-in person
* **api:** connect coding agents to a test environment
* **api:** count a push provider's pushes of the last 24 hours
* **api:** count a user's messages and conversations
* **api:** count an endpoint's deliveries of the last 24 hours
* **api:** count each environment's active users every hour
* **api:** count the conversations an environment starts
* **api:** delete an app's test data from the dashboard
* **api:** erase users and export what they wrote
* **api:** filter webhook events by state in API, SDK and dashboard
* **api:** give the dashboard short-lived environment tokens
* **api:** keep 90 days of message history on the Free plan
* **api:** keep earlier versions of edited and deleted messages
* **api:** key the dashboard's own writes with Idempotency-Key
* **api:** let members choose which messages push to them
* **api:** let owners and admins rename an app
* **api:** let owners delete their apps and organizations
* **api:** let owners lift a paid plan's spend limit
* **api:** let people connect an agent with read-only access
* **api:** let users report another member, with messages as evidence
* **api:** let users set push levels, request pushes and a pause
* **api:** limit each person to two Free organizations
* **api:** list an environment's users
* **api:** list an organization's payments on the Billing page
* **api:** list and disconnect an environment's coding agents
* **api:** lock an app or organization for deletion
* **api:** log each API request's outcome for 30 days
* **api:** mark a conversation read for a user from the server
* **api:** mark a conversation unread for one member
* **api:** name the person, change the password, unlink a provider
* **api:** pause live uploads at the plan's storage limit
* **api:** pause sends and end the plan when a payment is disputed
* **api:** preview the first link of a message (FR-14)
* **api:** read an organization's live messages by day and by app
* **api:** read unread totals and pick the push badge from clients
* **api:** record when each user was last active
* **api:** save push templates per language and set a user's language
* **api:** sell the paid plans through Paddle
* **api:** send a sample event to one webhook endpoint
* **api:** send silently or without a push from the server
* **api:** send system messages from the server
* **api:** set the edit window and attachment hosts per environment
* **api:** shadow-ban and deactivate a user
* **api:** show an organization's plan, month usage and spend limit
* **api:** show each payment's refunds on the Billing page
* **api:** sign people in to the dashboard with email and password
* **api:** sign people in to the dashboard with GitHub and Google
* **api:** sign the command line in with a device code
* **api:** test the pre-send hook with sample files
* **cli:** add the pingspan command line on API keys
* **cli:** get webhook events on this computer with pingspan listen
* **cli:** sign in with the browser, choose the app, and sign out
* **core:** bound each socket and tell clients when to reconnect
* **core:** carry chat over long-polling where WebSockets are blocked
* **core:** choose push templates by the recipient's language
* **core:** clear a conversation's pushes on the reader's devices
* **core:** count stored bytes and cap test environments at 1 GB
* **core:** count unread conversations and pick the push badge total
* **core:** edit messages and read the change feed
* **core:** email when a bucket fails, retire buckets on Free
* **core:** group conversations of up to 100 members
* **core:** keep a push log and read it through the API, SDK and MCP
* **core:** keep managed files in a customer's S3 bucket via a role
* **core:** keep managed files in the customer's own R2 or GCS bucket
* **core:** keep message requests on the recipient's membership
* **core:** key Chat Core's writes and check If-Match on message edits
* **core:** label attachments from the pre-send hook and the secret key
* **core:** limit how many messages each user sends
* **core:** log failed socket frames with a request id
* **core:** make an image's preview while completing its file
* **core:** mention members and choose which messages push
* **core:** meter billable messages and serve GET /v1/usage
* **core:** pause live sends at the organization's monthly limit
* **core:** promise contiguous versions with the conversation's version
* **core:** react to messages
* **core:** register push devices and keep push settings
* **core:** remove managed files with their message, user or tenant
* **core:** send a test push to a user's device
* **core:** send managed files by id and sign their links on every read
* **core:** send push.failed and push_provider.failing webhook events
* **core:** show which conversation members are online
* **core:** store each user's push level, request switch and pause
* **core:** upload managed files to an S3-compatible store
* **core:** warn on buckets that keep old versions, add SDK
* **dashboard:** rebuild the agent consent page to the approved design
* **dashboard:** sell the Starter and Growth plans
* **dashboard:** show billing and sell the paid plans
* **mcp:** add a test-only MCP server for coding agents
* **mcp:** host the MCP server with account sign-in
* **mcp:** read the request log with request_log_list
* **react-native:** follow the app lifecycle with the socket
* **react:** add the headless React hooks package
* **repo:** add test and live environments and scoped API keys
* **repo:** add the pre-send moderation hook
* **repo:** delete messages for everyone
* **repo:** deliver signed event webhooks with retries
* **repo:** list conversations with unread counts and read state
* **repo:** make message edits idempotent and open them to mcp_test
* **repo:** rate-limit failed credentials and secret keys
* **repo:** reply to a message
* **repo:** send attachments by external reference
* **repo:** show typing indicators in conversations
* **repo:** sign user tokens with per-tenant ES256 keys
* **repo:** store delivery acks and send delivery receipts
* **repo:** sync the inbox by a per-user change counter
* **repo:** unmatch, block, freeze and expire conversations
* **sdk:** answer message requests and list them apart from the inbox
* **sdk:** follow which conversation members are online
* **sdk:** honour reconnect advice and resend rate-limited frames
* **sdk:** keep conversation and inbox state for UIs
* **sdk:** keep delivered messages and positions behind a store port
* **sdk:** mark a conversation unread from the SDKs and React
* **sdk:** move the feed position on contiguous live versions
* **sdk:** queue every write in the store and replay it in order
* **sdk:** send an Idempotency-Key with every ChatServer write
* **sdk:** ship a CommonJS build beside the ES modules
* **sdk:** show and remove link previews from the SDKs, hooks and MCP
* **sdk:** test the pre-send hook with sample files
* **sdk:** upload managed files and renew their links
* **site:** show use-case examples beyond dating


### Bug Fixes

* **api:** ask Core to clear test data from a job, outside the lock
* **api:** keep one checkout open per organization
* **api:** key accept, decline and leave, and check every tenant write
* **api:** refuse NUL characters and cap metadata at 16 KB
* **api:** validate requests against the OpenAPI spec at the edge
* **core:** close sockets when the user token expires
* **core:** keep groups for their other members when erasing a user
* **core:** record each push before sending it, never twice
* **core:** tell the other members of the receipts a send moves
* **dashboard:** agree roles, team and organization pages with the API
* **dashboard:** match the sign-in pages to the design
* **dashboard:** settle the webhook and push settings found in QA
* **repo:** refuse PATCH bodies with unknown or no fields
* **sdk:** drop changes to unheld messages; load() returns newer edits
* **sdk:** hand the store to a new user's client before its owner check
* **sdk:** hold a sent message from the send's reply
* **sdk:** keep the change-feed position across a disconnect
* **sdk:** make ids without Web Crypto, which React Native lacks
* **sdk:** match a queued send only to the message its reply names
* **sdk:** never emit a receipt that goes back
* **sdk:** page gap repair and catch up after reconnect
* **sdk:** raise a sender's receipts in the inbox from their own message
* **sdk:** start a conversation handle before its first push, not at it
* **sdk:** start no store work until the client is first used
