'use strict';
/**
 * The addresses of the cloud, and a real connection with socket.io 4 - the only protocol of the adapter since 7.0.0.
 *
 * What the adapter relies on - answers (acks) in both directions, binary data, removing all listeners - is tested
 * against a real server, with every scheme of the address.
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('socket.io');
const {
    createCloudSocket,
    isProUrl,
    pongTimeout,
    sentBytes,
    toHttpUrl,
    DEFAULT_URL_NET,
    DEFAULT_URL_PRO,
    MAX_PONG_TIMEOUT,
    SLOWEST_UPLOAD,
} = require('../build/lib/cloudSocket');

const OPTIONS = { reconnection: false, rejectUnauthorized: true, timeout: 5000 };

/**
 * @param emitter what emits the event
 * @param event the name of the event
 */
const once = (emitter, event) => new Promise(resolve => emitter.on(event, (...args) => resolve(args)));

/**
 * Emits from the server and resolves with all arguments of the answer
 *
 * @param socket the socket on the server
 * @param args event and its arguments
 */
const ask = (socket, ...args) =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no answer')), 2000);
        socket.emit(...args, (...answer) => {
            clearTimeout(timer);
            resolve(answer);
        });
    });

describe('cloudSocket: the addresses', () => {
    it('starts with the redirectors of the clouds', () => {
        assert.equal(DEFAULT_URL_NET, 'https://iobroker.net:10555');
        assert.equal(DEFAULT_URL_PRO, 'https://iobroker.pro:10555');
        assert.equal(isProUrl(DEFAULT_URL_PRO), true);
        assert.equal(isProUrl(DEFAULT_URL_NET), false);
    });

    it('turns ws and wss into http and https, whatever the case', () => {
        assert.equal(toHttpUrl('wss://iobroker.pro:10556'), 'https://iobroker.pro:10556');
        assert.equal(toHttpUrl('WSS://iobroker.pro:10556'), 'https://iobroker.pro:10556');
        assert.equal(toHttpUrl('ws://localhost:10556'), 'http://localhost:10556');
        assert.equal(toHttpUrl('https://iobroker.pro:10555'), 'https://iobroker.pro:10555');
        // socket.io-client takes an upper case scheme for no TLS on port 80
        assert.equal(toHttpUrl('HTTPS://iobroker.pro:10555'), 'https://iobroker.pro:10555');
        assert.equal(toHttpUrl('Http://localhost:10555'), 'http://localhost:10555');
    });

    it('knows the addresses of ioBroker.pro', () => {
        assert.equal(isProUrl('https://iobroker.pro:10555'), true);
        assert.equal(isProUrl('wss://iobroker.pro:10556'), true);
        assert.equal(isProUrl('wss://iobroker.pro:10656'), true);
        assert.equal(isProUrl('https://iobroker.pro'), true);
        assert.equal(isProUrl('WSS://ioBroker.pro:10656'), true);
        assert.equal(isProUrl('https://iobroker.net:10555'), false);
        assert.equal(isProUrl('wss://iobroker.net:10556'), false);
        assert.equal(isProUrl(''), false);
    });
});

describe('cloudSocket: the pong after a big answer', () => {
    it('waits the ping timeout of the settings when little was sent', () => {
        assert.equal(pongTimeout(5000, 0), 5000);
        assert.equal(pongTimeout(5000, SLOWEST_UPLOAD), 6000);
        assert.equal(pongTimeout(5000, -1), 5000, 'a new manager counts from 0 again');
    });

    it('waits as long as the slowest upload needs for what was sent', () => {
        // all objects for vis-2 of a big system: 30 MB (2026-11-11, 20 s with 12 Mbit/s and a ping timeout of 5 s)
        assert.equal(pongTimeout(5000, 10 * SLOWEST_UPLOAD), 15000);
        assert.equal(pongTimeout(5000, 30 * 1024 * 1024), MAX_PONG_TIMEOUT);
    });

    it('waits not longer than the cloud waits for the pong of engine.io', () => {
        assert.equal(pongTimeout(5000, 1e10), MAX_PONG_TIMEOUT);
        assert.equal(pongTimeout(200_000, 0), 200_000, 'a longer ping timeout of the settings stays');
    });

    it('counts nothing for a socket it does not know', () => {
        assert.equal(sentBytes(null), 0);
        assert.equal(sentBytes(undefined), 0);
        assert.equal(sentBytes({}), 0);
    });
});

describe('cloudSocket: socket.io 4 against a real server', () => {
    let httpServer;
    let server;
    let url;
    let client;

    beforeEach(async () => {
        httpServer = http.createServer();
        // as the cloud: 100 MB per message
        server = new Server(httpServer, { transports: ['websocket'], maxHttpBufferSize: 1e8 });
        await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
        url = `ws://127.0.0.1:${httpServer.address().port}`;
    });

    afterEach(async () => {
        client?.disconnect();
        client = null;
        await new Promise(resolve => server.close(() => resolve()));
    });

    it('connects with a ws:// address', async () => {
        const connected = once(server, 'connection');
        client = createCloudSocket(url, OPTIONS);
        await once(client, 'connect');
        await connected;
        assert.equal(client.connected, true);
    });

    it('answers the server through the callback of an event', async () => {
        const connected = once(server, 'connection');
        client = createCloudSocket(url, OPTIONS);
        const [serverSocket] = await connected;

        client.on('mc', (socketId, command, id, callback) => callback(null, { socketId, command, id }));
        const answer = await ask(serverSocket, 'mc', 'browser1', 'getState', 'a.0.b');

        assert.deepEqual(answer, [null, { socketId: 'browser1', command: 'getState', id: 'a.0.b' }]);
    });

    it('gets the answer of the server to its own event', async () => {
        server.on('connection', socket =>
            socket.on('apikey', (key, version, uuid, callback) => callback(null, { validTill: 1, key })),
        );
        client = createCloudSocket(url, OPTIONS);

        const answer = await new Promise(resolve =>
            client.emit('apikey', '@pro_key', '6.4.0', 'uuid', (...args) => resolve(args)),
        );
        assert.deepEqual(answer, [null, { validTill: 1, key: '@pro_key' }]);
    });

    it('hands binary data over as it is', async () => {
        const connected = once(server, 'connection');
        client = createCloudSocket(url, OPTIONS);
        const [serverSocket] = await connected;
        const body = Buffer.from([0, 1, 2, 253, 254, 255]);

        client.on('html', (path, callback) => callback(null, 200, { 'content-type': 'image/png' }, body));
        const [error, status, headers, received] = await ask(serverSocket, 'html', '/a.png');

        assert.equal(error, null);
        assert.equal(status, 200);
        assert.deepEqual(headers, { 'content-type': 'image/png' });
        assert.ok(Buffer.isBuffer(received));
        assert.deepEqual(received, body);
    });

    it('removes all listeners with off() without arguments', async () => {
        const connected = once(server, 'connection');
        client = createCloudSocket(url, OPTIONS);
        const [serverSocket] = await connected;
        await once(client, 'connect');

        let calls = 0;
        client.on('pongg', () => calls++);
        client.off();
        serverSocket.emit('pongg');
        await new Promise(resolve => setTimeout(resolve, 200));

        assert.equal(calls, 0);
    });

    it('reports a cloud it cannot reach as connect_error', async () => {
        // a port nobody listens on
        const unused = http.createServer();
        await new Promise(resolve => unused.listen(0, '127.0.0.1', resolve));
        const port = unused.address().port;
        await new Promise(resolve => unused.close(resolve));
        client = createCloudSocket(`ws://127.0.0.1:${port}`, OPTIONS);

        const [error] = await once(client, 'connect_error');
        assert.ok(error);
        assert.equal(client.connected, false);
    });

    it('counts what it sends: events and answers, text and binary', async function () {
        this.timeout(10000);
        const size = 20 * 1024 * 1024;
        const connected = once(server, 'connection');
        client = createCloudSocket(url, OPTIONS);
        const [serverSocket] = await connected;
        await once(client, 'connect');
        const start = sentBytes(client);

        const received = once(serverSocket, 'big');
        client.emit('big', 'x'.repeat(size));
        const afterEvent = sentBytes(client);
        assert.ok(afterEvent - start >= size && afterEvent - start < size + 100, `event: ${afterEvent - start}`);
        const [text] = await received;
        assert.equal(text.length, size);

        const body = Buffer.alloc(1024 * 1024);
        client.on('html', (path, callback) => callback(null, 200, {}, body));
        await ask(serverSocket, 'html', '/a.png');
        const answer = sentBytes(client) - afterEvent;
        assert.ok(answer >= body.length && answer < body.length + 200, `binary answer: ${answer}`);
    });

    it('connects with socket.io 4 to an http:// address too, as the cloud and its redirector speak both', async () => {
        // as the redirector and the cloud: socket.io 4 that speaks engine.io 3 (socket.io 1.7) as well
        const bothHttp = http.createServer();
        const bothServer = new Server(bothHttp, { transports: ['websocket'], allowEIO3: true });
        await new Promise(resolve => bothHttp.listen(0, '127.0.0.1', resolve));
        const connected = once(bothServer, 'connection');
        client = createCloudSocket(`http://127.0.0.1:${bothHttp.address().port}`, OPTIONS);
        try {
            await once(client, 'connect');
            const [socket] = await connected;
            assert.equal(socket.conn.protocol, 4, 'engine.io 4 = socket.io 4');
            const received = new Promise(resolve => socket.on('big', resolve));
            const start = sentBytes(client);

            client.emit('big', 'x'.repeat(100_000));
            const sent = sentBytes(client) - start;
            assert.ok(sent >= 100_000 && sent < 100_100, `sent: ${sent}`);
            assert.equal((await received).length, 100_000);
        } finally {
            client.disconnect();
            client = null;
            await new Promise(resolve => bothServer.close(() => resolve()));
        }
    });
});
