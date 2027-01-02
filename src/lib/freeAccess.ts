/**
 * The free remote access via iobroker.net ends on 28 February 2027, announced on 1 January 2027. Until then the
 * adapter tells it in its log, in the system health of admin and in its settings. Afterwards the server refuses the
 * connection with the command `stop` and its own text, so nothing has to be told here any more.
 */

/** The first moment without the free remote access */
export const FREE_ACCESS_END = Date.parse('2027-03-01T00:00:00+01:00');

/** What ends, what remains and how to switch to iobroker.pro */
export const FREE_ACCESS_ANNOUNCEMENT = 'https://forum.iobroker.net/topic/86214';

/** For the log, which is English */
export const FREE_ACCESS_WARNING = `The free remote access via iobroker.net ends on 28.02.2027. Remote access remains available on iobroker.pro. Details: ${FREE_ACCESS_ANNOUNCEMENT}`;

/**
 * Whether this connection is the free remote access that will end: iobroker.net itself, not an own cloud
 *
 * @param cloudUrl the address the adapter connects with
 * @param now the time
 */
export function freeAccessEndsSoon(cloudUrl: string | undefined, now: number): boolean {
    return (
        now < FREE_ACCESS_END && /^(?:\w+:\/\/)?(?:[\w-]+\.)*iobroker\.net(?:[:/?#]|$)/i.test((cloudUrl || '').trim())
    );
}
