import WebSocket from 'ws';

/**
 * jarvis through the cloud.
 *
 * The client of the jarvis pages speaks socket.io 4 with the cloud (`/jarvis-socket/`). The cloud does not read the
 * socket.io packets: it sends them here as `mc <id> jv <data>`, and this relay hands them to the jarvis server of this
 * installation over a WebSocket of its own - engine.io 4, without polling. The engine.io frame is done here: a `4`
 * in front of every message, the pings of jarvis answered, its open packet taken. What jarvis sends goes back to the
 * cloud without its `4` as `jv <id> <packet>`. Neither the cloud nor this relay knows the events of jarvis.
 *
 * What the cloud sends (`data`):
 * - `{ type: 'connection', userAgent }` with a callback: opens the connection to jarvis and answers `null` once it is
 *   open, else the reason, which the browser shows
 * - a string: a socket.io packet (`0` is CONNECT, `2["message",…]` an event); a Buffer: a binary attachment
 * - `{ type: 'close' }`: the browser is gone
 *
 * What goes back: `jv <id> <packet>` (string or Buffer), and `jv <id> { type: 'close' }` when jarvis closed the
 * connection - the browser is closed then and connects anew.
 */

/** A packet of socket.io, or what the cloud tells about the connection */
export type JarvisData = string | Buffer | { type: string; userAgent?: string };

/** What goes to the cloud */
export type JarvisAnswer = string | Buffer | { type: 'close' };

/** The biggest message, as the cloud takes it */
const MAX_PAYLOAD = 100 * 1024 * 1024;

interface Connection {
    socket: WebSocket;
    open: boolean;
    /** What came before the connection was open */
    queue: (string | Buffer)[];
    /** The cloud closed it: it is not told back */
    closedByCloud: boolean;
}

export class JarvisRelay {
    private readonly connections: Record<string, Connection> = {};

    /**
     * @param log the log of the adapter
     * @param toCloud sends `jv <id> <data>` to the cloud
     * @param server where jarvis is, e.g. `ws://127.0.0.1:8400`; null if no jarvis instance is chosen
     */
    constructor(
        private readonly log: ioBroker.Logger,
        private readonly toCloud: (id: string, data: JarvisAnswer) => void,
        private server: string | null,
    ) {}

    /** Another jarvis instance, or none: the open connections stay till their browsers go */
    setServer(server: string | null): void {
        this.server = server;
    }

    /** How many browsers are connected to jarvis */
    get count(): number {
        return Object.keys(this.connections).length;
    }

    /**
     * One `mc <id> jv <data>` of the cloud
     *
     * @param id the id of the browser in the cloud
     * @param data a packet, or what the cloud tells about the connection
     * @param callback the answer to `connection`
     */
    handle(id: string, data: JarvisData, callback?: (error: string | null) => void): void {
        if (typeof data === 'string' || Buffer.isBuffer(data)) {
            this.send(id, data);
        } else if (data?.type === 'connection') {
            this.connect(id, data.userAgent, callback);
        } else if (data?.type === 'close') {
            this.log.debug(`[jarvis|${id}] remote client disconnected`);
            this.close(id);
        } else {
            this.log.warn(`[jarvis|${id}] unknown data from the cloud: ${JSON.stringify(data)}`);
            callback?.('unknown data');
        }
    }

    private connect(id: string, userAgent: string | undefined, callback?: (error: string | null) => void): void {
        let answered = false;
        const answer = (error: string | null): void => {
            if (!answered) {
                answered = true;
                callback?.(error);
            }
        };
        const server = this.server;
        if (!server) {
            this.log.info(
                `[jarvis|${id}] received a jarvis connection, but no jarvis instance is chosen in the settings`,
            );
            answer('jarvis is not enabled in the cloud adapter');
            return;
        }
        // the same browser again: the old connection goes
        this.close(id);

        this.log.debug(`[jarvis|${id}] establish connection to ${server}`);
        const socket = new WebSocket(`${server}/jarvis-socket/?EIO=4&transport=websocket`, {
            // jarvis checks the origin against its list of hosts; localhost is always on it
            origin: 'http://localhost',
            // jarvis tells its clients apart by their browser
            headers: userAgent ? { 'User-Agent': userAgent } : undefined,
            // the certificate of jarvis is not made for 127.0.0.1
            rejectUnauthorized: false,
            maxPayload: MAX_PAYLOAD,
        });
        const connection: Connection = { socket, open: false, queue: [], closedByCloud: false };
        this.connections[id] = connection;

        socket.on('open', () => {
            connection.open = true;
            this.log.debug(`[jarvis|${id}] connected`);
            for (const packet of connection.queue) {
                JarvisRelay.write(connection, packet);
            }
            connection.queue = [];
            answer(null);
        });

        socket.on('message', (data: Buffer, isBinary: boolean) => this.received(id, connection, data, isBinary));

        socket.on('error', error => {
            this.log.debug(`[jarvis|${id}] ${error.message}`);
            answer(`Cannot connect to jarvis (${server}): ${error.message}`);
        });

        socket.on('close', () => {
            if (this.connections[id] === connection) {
                delete this.connections[id];
            }
            answer(`Cannot connect to jarvis (${server})`);
            if (connection.open && !connection.closedByCloud) {
                this.log.debug(`[jarvis|${id}] closed by jarvis`);
                this.toCloud(id, { type: 'close' });
            }
        });
    }

    /** A frame of jarvis: engine.io 4 over a WebSocket */
    private received(id: string, connection: Connection, data: Buffer, isBinary: boolean): void {
        if (isBinary) {
            // a binary attachment goes as it is, without a type
            this.toCloud(id, data);
            return;
        }
        const text = data.toString();
        switch (text[0]) {
            case '4':
                // a message: the socket.io packet in it
                this.toCloud(id, text.substring(1));
                break;
            case '2':
                // ping: the pong carries what the ping carried
                connection.socket.send(`3${text.substring(1)}`);
                break;
            case '1':
                connection.socket.close();
                break;
            default:
                // `0` open, `3` pong, `6` noop
                break;
        }
    }

    /** A packet of the browser to jarvis */
    private send(id: string, packet: string | Buffer): void {
        const connection = this.connections[id];
        if (!connection) {
            this.log.debug(`[jarvis|${id}] no connection for a packet of the cloud`);
            return;
        }
        if (connection.open) {
            JarvisRelay.write(connection, packet);
        } else {
            connection.queue.push(packet);
        }
    }

    private static write(connection: Connection, packet: string | Buffer): void {
        if (typeof packet === 'string') {
            connection.socket.send(`4${packet}`);
        } else {
            connection.socket.send(packet);
        }
    }

    /**
     * Closes the connection of one browser
     *
     * @param id the id of the browser in the cloud
     */
    close(id: string): void {
        const connection = this.connections[id];
        if (connection) {
            connection.closedByCloud = true;
            delete this.connections[id];
            connection.socket.close();
        }
    }

    /** The connection to the cloud is gone, and with it all its browsers */
    closeAll(): void {
        for (const id of Object.keys(this.connections)) {
            this.close(id);
        }
    }
}
