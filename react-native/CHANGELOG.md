# Changelog

## 0.8.0 (2026-12-17)


### ⚠ BREAKING CHANGES

* **sdk:** stream AI replies into handle.state on devices
* **api:** send custom messages with their content in metadata

### Features

* **api:** send custom messages with their content in metadata
* **sdk:** add the conversation composer with drafts kept in the store
* **sdk:** stream AI replies into handle.state on devices


### Performance Improvements

* **sdk:** batch page persistence inside ConversationHandle sync loops
* **sdk:** catch up on-screen conversations first after a reconnect


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.10.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.10.0

## 0.7.3 (2026-12-15)


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.9.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.9.0

## 0.7.2 (2026-12-15)


### Build System

* **repo:** drop internal references from the public copy


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.2
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.2

## 0.7.1 (2026-12-15)


### Build System

* **repo:** publish the npm packages from the public mirror


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.1
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.1

## 0.7.0 (2026-12-14)


### ⚠ BREAKING CHANGES

* **api:** background sync from message pushes and on a schedule
* **sdk:** queue photos and files with their send, upload at replay

### Features

* **api:** background sync from message pushes and on a schedule
* **sdk:** keep the inbox and unread totals on the device
* **sdk:** queue photos and files with their send, upload at replay


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.8.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.8.0

## 0.6.1 (2026-12-13)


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
* **core:** mention members and choose which messages push
* **react-native:** add the SQLite store on op-sqlite
* **react-native:** follow the app lifecycle with the socket
* **react-native:** keep renewed file links in the device store
* **react-native:** run the React hooks on React Native
* **react:** add the headless React hooks package
* **sdk:** show and remove link previews from the SDKs, hooks and MCP


### Bug Fixes

* **ci:** hide system error dialogs on the test emulator
* **ci:** run the Maestro flows again when adb loses the device
* **ci:** wait for the emulator to stay idle before the device tests
* **react-native:** finish cut-short wipes, refuse calls after close
* **sdk:** make ids without Web Crypto, which React Native lacks


### Performance Improvements

* **ci:** speed up the device-android jobs


### Dependencies

* The following workspace dependencies were updated
  * devDependencies
    * @pingspan/sdk bumped to 0.2.0
  * peerDependencies
    * @pingspan/sdk bumped to 0.2.0
