# @pingspan/react-native

What a phone app needs on top of the [PingSpan](https://pingspan.dev) browser client: a
SQLite store through op-sqlite, so conversations show without the network; a lifecycle
that closes the connection in the background; and push device registration with Firebase,
Notifee or Expo Notifications.

Requires React Native 0.81 with the New Architecture, or Expo SDK 54 in a development
build.

```sh
npm install @pingspan/sdk @pingspan/react-native @op-engineering/op-sqlite @react-native-community/netinfo
```

Read the [React Native guide](https://pingspan.dev/docs/sdks/react-native/). With React,
the [hooks](https://pingspan.dev/docs/sdks/react/) take the store, lifecycle and push
device as props.

MIT licensed.
