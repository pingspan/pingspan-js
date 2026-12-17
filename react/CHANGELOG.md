# Changelog

## 0.10.0 (2026-12-17)


### ⚠ BREAKING CHANGES

* **sdk:** stream AI replies into handle.state on devices
* **api:** send custom messages with their content in metadata

### Features

* **api:** send custom messages with their content in metadata
* **react:** add useAgentStatus and useStopReply for AI replies
* **sdk:** add the conversation composer with drafts kept in the store
* **sdk:** add toConversationView for conversation list rows
* **sdk:** free conversation handles with release() and retain()
* **sdk:** group messages, the new messages line and seen marks
* **sdk:** mark every conversation read from the device, shown at once
* **sdk:** stream AI replies into handle.state on devices
* **site:** add the AI replies band and the /ai page
* **ui:** add the message list, toMessageView and the chat-thread block
* **ui:** show photos and view-once files full screen in the chat thread


### Bug Fixes

* **react:** call stopReply through the handle callback in useStopReply


### Performance Improvements

* **sdk:** catch up on-screen conversations first after a reconnect


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.10.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.10.0

## 0.9.0 (2026-12-15)


### Features

* **sdk:** close a view-once window and show what the user may open


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.9.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.9.0

## 0.8.2 (2026-12-15)


### Build System

* **repo:** drop internal references from the public copy


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.2
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.2

## 0.8.1 (2026-12-15)


### Build System

* **repo:** copy the npm packages to the public pingspan-js mirror
* **repo:** publish the npm packages from the public mirror


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.1
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.1

## 0.8.0 (2026-12-14)


### ⚠ BREAKING CHANGES

* **sdk:** queue mute, hide, notify mode, accept and decline offline

### Features

* **sdk:** keep the inbox and unread totals on the device
* **sdk:** queue mute, hide, notify mode, accept and decline offline
* **sdk:** queue reads and unread marks, shown at once in the inbox


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.0

## 0.7.0 (2026-12-13)


### Features

* **api:** turn on view-once media and document it with diagrams


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.7.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.7.0

## 0.6.0 (2026-12-12)


### Features

* **sdk:** jump to a message, and read one message by id
* **sdk:** show a reply's quote at any age, kept current


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.6.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.6.0

## 0.5.1 (2026-12-12)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.5.1
  * peerDependencies
    * @pingspan/sdk bumped to 0.5.1

## 0.5.0 (2026-12-12)


### Features

* **react:** keep the app mounted across users, store waits in client


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.5.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.5.0

## 0.4.0 (2026-12-12)


### Features

* **react-native:** recover the store after a key change, keep its key


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.4.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.4.0

## 0.3.0 (2026-12-11)


### Build System

* **repo:** add npm keywords and release every package as 0.3.0


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.3.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.3.0

## 0.2.0 (2026-12-11)


### Features

* **api:** read unread totals and pick the push badge from clients
* **api:** send silently or without a push from the server
* **core:** carry chat over long-polling where WebSockets are blocked
* **core:** mention members and choose which messages push
* **react-native:** run the React hooks on React Native
* **react:** add the headless React hooks package
* **sdk:** answer message requests and list them apart from the inbox
* **sdk:** mark a conversation unread from the SDKs and React
* **sdk:** show and remove link previews from the SDKs, hooks and MCP


### Bug Fixes

* **sdk:** hand the store to a new user's client before its owner check
* **sdk:** start no store work until the client is first used


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.2.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.2.0
