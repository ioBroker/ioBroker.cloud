# Older changes
## 7.0.0 (2026-11-28)
* (@GermanBluefox) (breaking) The adapter speaks only socket.io 4, with every address: `https://` and `wss://` name the same now. The clouds iobroker.net and iobroker.pro and their first address (port 10555) speak socket.io 4 and 1.7. socket.io-client 1.7 with its old dependencies is gone, and with it the way back to socket.io 1.7 when socket.io 4 could not be reached. An own cloud has to speak socket.io 4
* (@GermanBluefox) An address with the scheme in upper case (e.g. `HTTPS://iobroker.pro:10555`) is connected with TLS. Before, socket.io-client 4 took it for no TLS on port 80

## 6.4.0 (2026-11-15)
* (@GermanBluefox) Prepared the switch to socket.io 4: a cloud address with `wss://` is connected with socket.io 4. If it cannot be reached, the adapter goes back to the current cloud
* (@GermanBluefox) A cloud address counts as one of ioBroker.pro if it contains "iobroker.pro", whatever protocol and port it names. Before, only `https://iobroker.pro:<port>` did, so a pro key with `wss://iobroker.pro:<port>` was sent to `https://iobroker.pro:10555`
* (@GermanBluefox) After a big answer (e.g. all objects for the editor of vis-2 via the cloud) the adapter waits longer for the pong of the cloud: as long as a slow upload needs for what was sent, at most 160 seconds. Before, it disconnected with "Ping timeout" while the answer was still on its way, and the editor never got its objects
* (@GermanBluefox) After a lost connection the adapter always comes back: if it cannot get its app-key at the start because the network or the server is away (timeout, no DNS, reset, 5xx), it tries again after 10 seconds, then twice as long each time, at most every 5 minutes. Before, only "connection refused" was retried; any other network error (e.g. `ETIMEDOUT`) ended the start, and the instance stayed alive without a connection to the cloud. The request for the app-key now gives up after 15 seconds instead of minutes. A wrong login still stops with an error

## 6.3.0 (2026-11-09)
* (@GermanBluefox) Commands from the cloud run as the "access as" user of the web instance and no longer always as admin. If this user is restricted, the pages of web and admin only have its rights via cloud

## 6.2.11 (2026-10-16)
* (@GermanBluefox) The adapter is stopped with `terminate()` only, `process.exit()` is no longer used (compact mode)
* (@GermanBluefox) Added the missing translations and the Ukrainian words for the blockly block
* (@GermanBluefox) Corrected the responsive sizes of the settings dialog
* (@GermanBluefox) Removed the unused dependency `cookie-parser`

## 6.2.10 (2026-10-14)
* (@GermanBluefox) Corrected the loading of materialized configurations on ioBroker.pro

## 6.2.8 (2026-10-12)
* (@GermanBluefox) The states `alive` and `onScreen` of an app device are corrected to type boolean if an earlier version created them as string, so values written to them are no longer refused

## 6.2.7 (2026-10-10)
* (@GermanBluefox) Added buttons to check if the applications are running and reachable

## 6.2.6 (2026-09-28)
* (@GermanBluefox) Added new App state: onScreen

## 6.2.5 (2026-09-24)
* (@GermanBluefox) A POST body that arrives as a buffer is decoded instead of stringified, so the telemetry of the visu apps is no longer lost on its way through the cloud
* (@GermanBluefox) An empty body for a reported value, and a command without `deviceName`/`name`, are logged instead of being dropped silently

## 6.2.4 (2026-09-21)
* (@GermanBluefox) Updated packages

## 6.2.1 (2026-09-17)
* (@GermanBluefox) Updated packages
* (@GermanBluefox) Clear subscriptions on cloud disconnection

## 6.1.3 (2026-08-26)
- (copilot) Adapter requires node.js >= 22 now
- (copilot) Migrated blockly to TypeScript

## 6.1.2 (2026-06-13)
* (@GermanBluefox) Added support of credentials manager

## 6.0.5 (2026-06-01)
* (bluefox) Corrected the command object to be writable

## 6.0.4 (2026-05-17)
* (bluefox) Respect the types of states if writing from visu app

## 6.0.1 (2026-03-04)
* (bluefox) Added communication with new android application
* (bluefox) Dropped support node 18
* (bluefox) Implemented QR Code for ioBroker.visu app

## 5.1.2 (2025-11-01)
* (bluefox) Fixing cloud connection error

## 5.1.0 (2025-08-19)
* (bluefox) updated socket classes
* (bluefox) minimum required node.js version is 18
* (bluefox) used `@iobroker/eslint-config`
* (bluefox) Rewritten with TypeScript
* (bluefox) Added the possibility to hide vis(2) editor in the cloud

## 5.0.1 (2024-02-22)
* (bluefox) updated socket classes and fixed vis-2 error if connected via cloud
* (bluefox) minimum required node.js version is 16

## 4.4.1 (2023-04-17)
* (bluefox) allowed to use "neural" voices for aws text-to-speech engine

## 4.4.0 (2023-04-03)
* (bluefox) Corrected error with `name` command
* (bluefox) Corrected `text2speech` functionality

## 4.3.1 (2022-12-22)
* (bluefox) Downgrade of axios package to 0.27.2

## 4.3.0 (2022-10-27)
* (bluefox) Corrected work with lovelace

## 4.2.3 (2022-10-10)
* (Apollon77) Prepare for future js-controller versions
* (bluefox) Corrected error with iobroker.pro and delete object

## 4.2.2 (2022-08-24)
* (bluefox) Corrected error with service's list and admin6

## 4.2.1 (2022-07-20)
* (bluefox) Used a new version of a socket library.

## 4.2.0 (2022-07-05)
* (bluefox) Added preparations for Admin 6

## 4.1.2 (2022-06-22)
* (bluefox) Added preparations for Admin 6
* (bluefox) Added better error reporting
* (bluefox) Removed outdated `request` library
* (bluefox) Used common sockets (could be buggy)

## 4.1.1 (2022-02-19)
* Important: Requires `js-controller` 3.1 at least!
* (Apollon77) Add some checks to prevent issues with missing data
* (Apollon77) FIx some crash cases reported by Sentry
* (Apollon77) pass HEAD requests without body (Sentry IOBROKER-CLOUD-14)

## 4.1.0 (2021-07-17)
* (bluefox) Added support for new javascript

## 4.0.11 (2021-05-12)
* (bluefox) Fixed the connection issue with the cloud
* (bluefox) Added support for Admin5

## 4.0.10 (2021-02-18)
* (Apollon77) Fix crash case (Sentry IOBROKER-CLOUD-X)

## 4.0.9 (2021-02-01)
* (bluefox) Support of lovelace via ioBroker.pro
* (bluefox) Fixed error with the admin

## 4.0.8 (2021-01-31)
* (Apollon77) Prevent a crash case (Sentry IOBROKER-CLOUD-S)
* (bluefox) fix usage of credentials

## 4.0.7 (2021-01-30)
* (bluefox) Show the invalid authentication message

## 4.0.4 (2021-01-26)
* (bluefox) Stop all timers on the unloading

## 4.0.3 (2021-01-26)
* (bluefox) Added the ignoring of restart on disconnect by the redirection

## 4.0.2 (2021-01-24)
* (Apollon77) Make sure states which were not set or expired do not crash when requested via services (Sentry IOBROKER-CLOUD-P)

## 4.0.1 (2021-01-16)
* (Apollon77) Prevent crash case (Sentry IOBROKER-CLOUD-N)

## 4.0.0  (2020-12-14)
* (bluefox) Breaking change! Alexa was removed from cloud adapter.
* (bluefox) Allowed to use the login and password for authentication.

## 3.1.0 (2020-10-31)
* (bluefox) Implemented the easy simpleApi commands (not all)

## 3.0.5 (2020-10-30)
* (Apollon77) Make sure that subscribe patterns are strings (Sentry IOBROKER-CLOUD-D)

## 3.0.4 (2020-07-16)
* (Apollon77) crash prevented when socket is not connected (Sentry IOBROKER-CLOUD-8)

## 3.0.3 (2020-04-14)
* (bluefox) Updated socket.io version
* (bluefox) Added sentry.io reporting

## 3.0.2 (2020-02-23)
* (Apollon77) fix for pot. crash when used with web 3.x

## 3.0.1 (2020-01-05)
* (bluefox) Breaking changes: no alexa support. Use ioBroker.iot for that.
* (bluefox) Support of multiple clients for .pro

## 2.8.0 (2019-11-13)
* (bluefox) Connects your ioBroker server to the ioBroker cloud

## 2.7.1 (2018-09-07)
* (Apollon77) Enhancements for Custom Skill

## 2.7.0 (2018-06-18)
* (bluefox) Multilingual names were corrected

## 2.6.2 (2018-06-18)
* (Apollon77/AlCalzone/Bluefox) Several fixes

## 2.6.1 (2018-05-04)
* (bluefox) Support of custom alexa skill

## 2.5.0 (2018-03-17)
* (bluefox) Added actions on commands from server: wait, stop, redirect; to control load of the server by start.

## 2.4.7 (2018-02-09)
* (bluefox) Small changes in the configuration dialog
* (bluefox) add information about the expiring of remote access

## 2.4.6 (2018-02-09)
* (bluefox) Adding of new devices is fixed

## 2.4.5 (2018-01-29)
* (bluefox) Changes for Admin 3

## 2.4.4 (2018-01-20)
* (bluefox) The errors by controlling of temperature are caught now

## 2.4.2 (2018-01-20)
* (bluefox) Do not subscribe all objects

## 2.2.0 (2017-12-22)
* (bluefox) Better update of the devices in configuration dialog

## 2.1.1 (2017-12-11)
* (bluefox) Add settings for the ping timeout
* (grimneko) corrected some spelling mistakes
* (grimneko) update readme for IFTTT

## 2.1.0 (2017-12-06)
* (bluefox) Allowed disabling alexa service by state

## 2.0.8 (2017-11-28)
* (bluefox / Philipp Beckers) Translations

## 2.0.7 (2017-10-29)
* (bluefox) Changes for socket-io

## 2.0.6 (2017-10-26)
* (bluefox) Fixed small error in configuration
* (bluefox) Send uuid to cloud for authentication

## 2.0.5 (2017-09-26)
* (bluefox) The small custom service reaction improvement

## 2.0.4 (2017-09-12)
* (bluefox) Allowed access to admin via iobroker.pro
* (c-klinger) Added settings for the connection timeout

## 1.0.8 (2017-07-13)
* (bluefox) Allowed control light colors

## 1.0.7 (2017-06-26)
* (bluefox) AI deactivated
* (bluefox) changed a ping interval from 10 to 30 seconds
* (bluefox) fix double auth on connect

## 1.0.3 (2017-05-23)
* (bluefox) Rename some german words

## 1.0.2 (2017-05-23)
* (bluefox) Support for IFTTT

## 1.0.0 (2017-05-22)
* (bluefox) Catch an error if the invalid smart name set

## 0.8.2 (2017-04-24)
* (bluefox) controls of colors (english only)
* (bluefox) request temperature (target temperature and sensor temperature, english only)
* (bluefox) support for double names

## 0.7.1 (2017-04-05)
* (bluefox) Fixed reconnection

## 0.7.0 (2017-04-01)
* (bluefox) Try to fix reconnection

## 0.6.12 (2017-03-26)
* (bluefox) Try to fix error with names

## 0.6.11 (2017-03-20)
* (bluefox) Fixed scrollbar in configuration

## 0.6.10 (2017-03-03)
* (bluefox) Add tooltips in config
* (bluefox) Add workaround for alexa reconnection

## 0.6.9 (2017-02-17)
* (bluefox) Allowed using more than one smart name

## 0.6.8 (2017-02-16)
* (bluefox) Fix deactivation of enums

## 0.6.7 (2017-02-14)
* (bluefox) allow buttons to be controller with alexa

## 0.6.5 (2017-02-06)
* (bluefox) print warnings for invalid states

## 0.6.3 (2017-01-28)
* (bluefox) fix enum names
* (bluefox) add helper states and response text

## 0.6.2 (2017-01-25)
* (bluefox) add option "Place function in names first"

## 0.6.1 (2017-01-24)
* (bluefox) fix reconnect
* (bluefox) change smartName structure

## 0.5.0 (2017-01-20)
* (bluefox) add value by ON

## 0.4.2 (2017-01-12)
* (bluefox) add daily restart

## 0.4.1 (2017-01-06)
* (bluefox) use devices with ":" symbols in the names
* (bluefox) add debug outputs

## 0.4.0 (2017-01-06)
* (bluefox) Support of english language
* (bluefox) Use rooms of channel and not only states

## 0.3.3 (2017-01-02)
* (bluefox) Fix error with smartNames
* (bluefox) Take the superset of actions for group and not the last one
* (bluefox) if a group has switches and dimmers, turn devices OFF if the percent level is less than 30%
* (bluefox) Remember ON level for dimmers to switch it later ON

## 0.3.0 (2016-12-29)
* (bluefox) Implement Heating profile for Alexa

## 0.2.0 (2016-12-13)
* (bluefox) support of amazon alexa

## 0.1.2 (2016-11-17)
* (bluefox) update socket.io

## 0.1.1 (2016-10-23)
* (bluefox) update some packages

## 0.1.0 (2016-08-01)
* (bluefox) support of read/write files
