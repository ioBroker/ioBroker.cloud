'use strict';
/**
 * jarvis through the cloud: the relay against a real socket.io 4 server set up as jarvis sets up its own - the path
 * `/jarvis-socket/`, EIO3 allowed, the origin checked against the list of hosts.
 *
 * The cloud is played by the test: it hands the socket.io packets of a browser to the relay as they come out of
 * engine.io (`0`, `2[...]`) and gets back what jarvis sends.
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('socket.io');
const { JarvisRelay } = require('../build/lib/jarvisSocket');

const ID = 'browser-1';

const log = { silly() {}, debug() {}, info() {}, warn() {}, error() {}, level: 'info' };

/**
 * @param condition what is waited for
 * @param ms how long at most
 */
async function until(condition, ms = 2000) {
    const end = Date.now() + ms;
    while (!condition()) {
        if (Date.now() > end) {
            throw new Error('timeout');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

/**
 * A server as jarvis opens it (`lib/server.js` of iobroker.jarvis), with the host list in "list" mode
 *
 * @param options more options of socket.io
 */
async function jarvisServer(options = {}) {
    const server = http.createServer();
    const hosts = ['localhost', '127.0.0.1'];
    const io = new Server({
        path: '/jarvis-socket/',
        allowEIO3: true,
        ...options,
        cors: {
            origin: (origin, callback) => {
                origin = origin || '(direct access to the port)';
                if (hosts.some(host => origin.includes(host))) {
                    return callback(null, origin);
                }
                return callback('Access from domain not allowed');
            },
        },
    });
    io.attach(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const sockets = [];
    io.on('connection', socket => sockets.push(socket));
    return {
        io,
        sockets,
        url: `ws://127.0.0.1:${server.address().port}`,
        close: () => new Promise(resolve => io.close(() => resolve())),
    };
}

/** The cloud: what the relay sends back */
function cloud(server) {
    const sent = [];
    const relay = new JarvisRelay(log, (id, data) => sent.push([id, data]), server);
    const connect = userAgent =>
        new Promise(resolve => relay.handle(ID, { type: 'connection', userAgent }, error => resolve(error)));
    return { relay, sent, connect };
}

describe('jarvisSocket: the relay to the jarvis server', () => {
    let jarvis;

    afterEach(async () => {
        await jarvis?.close();
        jarvis = null;
    });

    it('connects with the origin and the browser of the user and passes the packets both ways', async () => {
        jarvis = await jarvisServer();
        const { relay, sent, connect } = cloud(jarvis.url);
        const connected = connect('Mozilla/5.0 Firefox/140.0');
        // the CONNECT of the browser comes before the connection is open
        relay.handle(ID, '0');
        assert.equal(await connected, null);
        await until(() => jarvis.sockets.length === 1);
        const socket = jarvis.sockets[0];
        assert.equal(socket.request.headers['user-agent'], 'Mozilla/5.0 Firefox/140.0');

        // the answer to the CONNECT, without the 4 of engine.io
        await until(() => sent.length === 1);
        assert.equal(sent[0][0], ID);
        assert.match(sent[0][1], /^0\{"sid":"[^"]+"\}$/);

        // an event of the browser, as jarvis sends its messages in chunks
        const received = new Promise(resolve => socket.on('message', resolve));
        relay.handle(ID, '2["message",{"messageId":"m1","index":0,"length":1,"chunk":"{}"}]');
        assert.deepEqual(await received, { messageId: 'm1', index: 0, length: 1, chunk: '{}' });

        // an event of jarvis
        socket.emit('_version', 'version', '3.1.8');
        await until(() => sent.length === 2);
        assert.deepEqual(sent[1], [ID, '2["_version","version","3.1.8"]']);
        assert.equal(relay.count, 1);
        relay.closeAll();
    });

    it('passes binary attachments both ways', async () => {
        jarvis = await jarvisServer();
        const { relay, sent, connect } = cloud(jarvis.url);
        const connected = connect();
        relay.handle(ID, '0');
        assert.equal(await connected, null);
        await until(() => jarvis.sockets.length === 1 && sent.length === 1);
        const socket = jarvis.sockets[0];

        socket.emit('file', Buffer.from([1, 2, 3]));
        await until(() => sent.length === 3);
        assert.equal(sent[1][1], '51-["file",{"_placeholder":true,"num":0}]');
        assert.deepEqual(sent[2][1], Buffer.from([1, 2, 3]));

        const received = new Promise(resolve => socket.on('upload', resolve));
        relay.handle(ID, '51-["upload",{"_placeholder":true,"num":0}]');
        relay.handle(ID, Buffer.from([4, 5]));
        assert.deepEqual(await received, Buffer.from([4, 5]));
        relay.closeAll();
    });

    it('answers the pings of jarvis', async () => {
        jarvis = await jarvisServer({ pingInterval: 50, pingTimeout: 100 });
        const { relay, sent, connect } = cloud(jarvis.url);
        const connected = connect();
        relay.handle(ID, '0');
        assert.equal(await connected, null);
        await until(() => jarvis.sockets.length === 1);
        const disconnected = [];
        jarvis.sockets[0].on('disconnect', reason => disconnected.push(reason));
        await new Promise(resolve => setTimeout(resolve, 400));
        assert.deepEqual(disconnected, []);
        // the pings stay between the relay and jarvis
        assert.equal(sent.length, 1);
        relay.closeAll();
    });

    it('tells the cloud when jarvis closes the connection, and jarvis when the browser is gone', async () => {
        jarvis = await jarvisServer();
        const { relay, sent, connect } = cloud(jarvis.url);
        const connected = connect();
        relay.handle(ID, '0');
        assert.equal(await connected, null);
        await until(() => jarvis.sockets.length === 1 && sent.length === 1);

        jarvis.sockets[0].disconnect(true);
        await until(() => sent.some(([, data]) => data?.type === 'close'));
        // the DISCONNECT of socket.io went first
        assert.deepEqual(sent.slice(1), [
            [ID, '1'],
            [ID, { type: 'close' }],
        ]);
        assert.equal(relay.count, 0);

        // the browser connects anew; then it goes
        const reconnected = connect();
        relay.handle(ID, '0');
        assert.equal(await reconnected, null);
        await until(() => jarvis.sockets.length === 2);
        const gone = new Promise(resolve => jarvis.sockets[1].on('disconnect', resolve));
        relay.handle(ID, { type: 'close' });
        await gone;
        await new Promise(resolve => setTimeout(resolve, 50));
        // the cloud closed it: nothing goes back
        assert.equal(sent.filter(([, data]) => data?.type === 'close').length, 1);
        assert.equal(relay.count, 0);
    });

    it('answers why it cannot connect', async () => {
        const none = cloud(null);
        assert.equal(await none.connect(), 'jarvis is not enabled in the cloud adapter');

        jarvis = await jarvisServer();
        const port = new URL(jarvis.url).port;
        await jarvis.close();
        jarvis = null;
        const away = cloud(`ws://127.0.0.1:${port}`);
        const error = await away.connect();
        assert.match(error, /^Cannot connect to jarvis \(ws:\/\/127\.0\.0\.1:\d+\)/);
        assert.equal(away.relay.count, 0);
    });

    it('drops a packet for a browser it does not know', () => {
        const { relay, sent } = cloud('ws://127.0.0.1:1');
        relay.handle(ID, '2["x"]');
        assert.deepEqual(sent, []);
    });
});
