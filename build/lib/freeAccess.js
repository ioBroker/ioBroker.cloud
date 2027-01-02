"use strict";
/**
 * The free remote access via iobroker.net ends on 28 February 2027, announced on 1 January 2027. Until then the
 * adapter tells it in its log, in the system health of admin and in its settings. Afterwards the server refuses the
 * connection with the command `stop` and its own text, so nothing has to be told here any more.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.FREE_ACCESS_WARNING = exports.FREE_ACCESS_ANNOUNCEMENT = exports.FREE_ACCESS_END = void 0;
exports.freeAccessEndsSoon = freeAccessEndsSoon;
/** The first moment without the free remote access */
exports.FREE_ACCESS_END = Date.parse('2027-03-01T00:00:00+01:00');
/** What ends, what remains and how to switch to iobroker.pro */
exports.FREE_ACCESS_ANNOUNCEMENT = 'https://forum.iobroker.net/topic/86214';
/** For the log, which is English */
exports.FREE_ACCESS_WARNING = `The free remote access via iobroker.net ends on 28.02.2027. Remote access remains available on iobroker.pro. Details: ${exports.FREE_ACCESS_ANNOUNCEMENT}`;
/**
 * Whether this connection is the free remote access that will end: iobroker.net itself, not an own cloud
 *
 * @param cloudUrl the address the adapter connects with
 * @param now the time
 */
function freeAccessEndsSoon(cloudUrl, now) {
    return (now < exports.FREE_ACCESS_END && /^(?:\w+:\/\/)?(?:[\w-]+\.)*iobroker\.net(?:[:/?#]|$)/i.test((cloudUrl || '').trim()));
}
//# sourceMappingURL=freeAccess.js.map