"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.JarvisRelay = void 0;
const ws_1 = __importDefault(require("ws"));
/** The biggest message, as the cloud takes it */
const MAX_PAYLOAD = 100 * 1024 * 1024;
class JarvisRelay {
    log;
    toCloud;
    server;
    connections = {};
    /**
     * @param log the log of the adapter
     * @param toCloud sends `jv <id> <data>` to the cloud
     * @param server where jarvis is, e.g. `ws://127.0.0.1:8400`; null if no jarvis instance is chosen
     */
    constructor(log, toCloud, server) {
        this.log = log;
        this.toCloud = toCloud;
        this.server = server;
    }
    /** Another jarvis instance, or none: the open connections stay till their browsers go */
    setServer(server) {
        this.server = server;
    }
    /** How many browsers are connected to jarvis */
    get count() {
        return Object.keys(this.connections).length;
    }
    /**
     * One `mc <id> jv <data>` of the cloud
     *
     * @param id the id of the browser in the cloud
     * @param data a packet, or what the cloud tells about the connection
     * @param callback the answer to `connection`
     */
    handle(id, data, callback) {
        if (typeof data === 'string' || Buffer.isBuffer(data)) {
            this.send(id, data);
        }
        else if (data?.type === 'connection') {
            this.connect(id, data.userAgent, callback);
        }
        else if (data?.type === 'close') {
            this.log.debug(`[jarvis|${id}] remote client disconnected`);
            this.close(id);
        }
        else {
            this.log.warn(`[jarvis|${id}] unknown data from the cloud: ${JSON.stringify(data)}`);
            callback?.('unknown data');
        }
    }
    connect(id, userAgent, callback) {
        let answered = false;
        const answer = (error) => {
            if (!answered) {
                answered = true;
                callback?.(error);
            }
        };
        const server = this.server;
        if (!server) {
            this.log.info(`[jarvis|${id}] received a jarvis connection, but no jarvis instance is chosen in the settings`);
            answer('jarvis is not enabled in the cloud adapter');
            return;
        }
        // the same browser again: the old connection goes
        this.close(id);
        this.log.debug(`[jarvis|${id}] establish connection to ${server}`);
        const socket = new ws_1.default(`${server}/jarvis-socket/?EIO=4&transport=websocket`, {
            // jarvis checks the origin against its list of hosts; localhost is always on it
            origin: 'http://localhost',
            // jarvis tells its clients apart by their browser
            headers: userAgent ? { 'User-Agent': userAgent } : undefined,
            // the certificate of jarvis is not made for 127.0.0.1
            rejectUnauthorized: false,
            maxPayload: MAX_PAYLOAD,
        });
        const connection = { socket, open: false, queue: [], closedByCloud: false };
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
        socket.on('message', (data, isBinary) => this.received(id, connection, data, isBinary));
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
    received(id, connection, data, isBinary) {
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
    send(id, packet) {
        const connection = this.connections[id];
        if (!connection) {
            this.log.debug(`[jarvis|${id}] no connection for a packet of the cloud`);
            return;
        }
        if (connection.open) {
            JarvisRelay.write(connection, packet);
        }
        else {
            connection.queue.push(packet);
        }
    }
    static write(connection, packet) {
        if (typeof packet === 'string') {
            connection.socket.send(`4${packet}`);
        }
        else {
            connection.socket.send(packet);
        }
    }
    /**
     * Closes the connection of one browser
     *
     * @param id the id of the browser in the cloud
     */
    close(id) {
        const connection = this.connections[id];
        if (connection) {
            connection.closedByCloud = true;
            delete this.connections[id];
            connection.socket.close();
        }
    }
    /** The connection to the cloud is gone, and with it all its browsers */
    closeAll() {
        for (const id of Object.keys(this.connections)) {
            this.close(id);
        }
    }
}
exports.JarvisRelay = JarvisRelay;
//# sourceMappingURL=jarvisSocket.js.map