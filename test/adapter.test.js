'use strict';
/**
 * The adapter itself against a cloud and a web instance played by the test: nothing leaves this computer.
 *
 * `@iobroker/adapter-core` is replaced, as it needs an installed js-controller.
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { Server } = require('socket.io');

/** An adapter with its objects and states in the memory */
class FakeAdapter extends EventEmitter {
    constructor(options) {
        super();
        this.options = options;
        this.namespace = 'cloud.0';
        this.name = 'cloud';
        this.instance = 0;
        this.version = '1.2.3';
        this.host = 'host';
        this.config = {};
        this.states = {};
        this.objects = {};
        this.logs = [];
        this.log = { level: 'info' };
        for (const level of ['silly', 'debug', 'info', 'warn', 'error']) {
            this.log[level] = text => this.logs.push(`${level}: ${text}`);
        }
    }
    id = id => (id.startsWith('cloud.0.') ? id : `cloud.0.${id}`);
    getForeignObjectAsync = async id => this.objects[id] || null;
    getObjectAsync = async id => this.objects[this.id(id)] || null;
    setObjectAsync = async (id, obj) => void (this.objects[this.id(id)] = obj);
    extendObjectAsync = async (id, obj) => void Object.assign(this.objects[this.id(id)].common, obj.common);
    setState = (id, val, ack) => void (this.states[this.id(id)] = { val, ack });
    setStateAsync = async (id, val, ack) => this.setState(id, val, ack);
    getForeignStateAsync = async id => this.states[id] || null;
    calculatePermissions = (user, _commands, cb) => cb({ user, groups: [] });
    subscribeStates = () => {};
    subscribeForeignObjectsAsync = async () => {};
}

/** Loads the adapter with the fake core */
function loadAdapter() {
    const load = Module._load;
    Module._load = function (request, ...args) {
        return request === '@iobroker/adapter-core'
            ? { Adapter: FakeAdapter, commonTools: {}, EXIT_CODES: {} }
            : load.call(this, request, ...args);
    };
    try {
        return require('../build/main.js');
    } finally {
        Module._load = load;
    }
}

async function until(condition, what) {
    const end = Date.now() + 1500;
    while (!condition()) {
        if (Date.now() > end) {
            throw new Error(`timeout: ${what}`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

describe('The adapter', () => {
    const createAdapter = loadAdapter();
    let cloud;
    let cloudServer;
    let web;
    let webPort;
    let cloudPort;
    let requested;
    let cloudSocket;
    let adapter;

    beforeEach(async () => {
        requested = [];
        cloudSocket = null;
        web = http.createServer((req, res) => {
            requested.push(req.url);
            if (req.url.startsWith('/missing')) {
                res.statusCode = 404;
                res.end('<html>404</html>');
            } else {
                res.end('page');
            }
        });
        webPort = await listen(web);
        cloudServer = http.createServer();
        cloud = new Server(cloudServer);
        cloud.on('connection', socket => {
            socket.on('apikey', (_key, _version, _uuid, cb) => {
                cloudSocket = socket;
                cb(null);
            });
        });
        cloudPort = await listen(cloudServer);

        adapter = createAdapter();
        adapter.config = {
            apikey: 'test-key',
            cloudUrl: `http://127.0.0.1:${cloudPort}`,
            instance: 'web.0',
            allowAdmin: '',
            lovelace: '',
            allowedServices: '*',
            pingTimeout: 5000,
        };
        adapter.objects['system.meta.uuid'] = { native: { uuid: 'uuid' } };
        adapter.objects['system.adapter.web.0'] = {
            _id: 'system.adapter.web.0',
            common: { enabled: true, version: '10.0.0' },
            native: { port: webPort, bind: '127.0.0.1' },
        };
    });

    afterEach(async () => {
        await new Promise(resolve => adapter.options.unload(resolve));
        await cloud.close();
        web.closeAllConnections();
        await new Promise(resolve => web.close(resolve));
    });

    const start = async () => {
        void adapter.options.ready();
        await until(() => cloudSocket, 'connection');
        await until(() => adapter.states['cloud.0.info.connection']?.val, 'info.connection');
    };
    const get = url =>
        new Promise(resolve => cloudSocket.emit('html', url, (error, status, _headers, body) =>
            resolve({ error, status, body: body?.toString() }),
        ));
    const service = data => new Promise(resolve => cloudSocket.emit('service', data, resolve));

    it('connects without a redundant pair as before', start);

    it('does not connect before the host is the master', async () => {
        let activate;
        adapter.redundancy = { whenActive: () => new Promise(resolve => (activate = resolve)) };
        void adapter.options.ready();
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(cloudSocket, null);
        assert.deepEqual(adapter.states, {});
        // what js-controller may call meanwhile
        adapter.options.objectChange('system.adapter.web.5', null);
        await adapter.options.stateChange('cloud.0.services.ifttt', { val: 1, ack: false });
        activate();
        await until(() => cloudSocket, 'connection');
    });

    it('can be stopped while it waits', async () => {
        adapter.redundancy = { whenActive: () => new Promise(() => {}) };
        void adapter.options.ready();
        await new Promise(resolve => adapter.options.unload(resolve));
        assert.equal(cloudSocket, null);
    });

    it('connects without a usable instance: the services do not need one', async () => {
        adapter.objects['system.adapter.web.0'].common.enabled = false;
        await start();
        assert.equal((await get('/index.html')).status, 404);
        assert.deepEqual(await service({ name: 'custom_test', data: 'value' }), { result: 'Ok' });
    });

    it('takes the event of IFTTT', async () => {
        await start();
        cloudSocket.emit('ifttt', { id: 'test', data: 'on' });
        await until(() => adapter.states['cloud.0.services.test'], 'state');
        assert.deepEqual(adapter.states['cloud.0.services.test'], { val: 'on', ack: true });
    });

    it('makes the states of custom services writable, as they are written without ack', async () => {
        const id = 'cloud.0.services.custom_old';
        adapter.objects[id] = { type: 'state', common: { name: 'My name', write: false }, native: {} };
        await start();
        assert.deepEqual(await service({ name: 'custom_old', data: '1' }), { result: 'Ok' });
        assert.deepEqual(await service({ name: 'custom_new', data: '2' }), { result: 'Ok' });
        assert.deepEqual(adapter.states[id], { val: '1', ack: false });
        assert.deepEqual(adapter.objects[id].common, { name: 'My name', write: true });
        assert.equal(adapter.objects['cloud.0.services.custom_new'].common.write, true);
    });

    it('requests the files of adapters from web if no admin is selected', async () => {
        await start();
        const answer = await get('/adapter/ping/webcomponents/ping-device.json');
        assert.equal(answer.status, 200);
        assert.deepEqual(requested, ['/adapter/ping/webcomponents/ping-device.json']);
    });

    it('does not reach admin if none is selected, and tells it only once', async () => {
        await start();
        assert.equal((await get('/admin/index.html')).status, 404);
        assert.equal((await get('/js/adapter-settings.js')).status, 404);
        assert.deepEqual(requested, []);
        const logs = adapter.logs.filter(text => text.includes('no admin instance is selected'));
        assert.deepEqual(logs.map(text => text.split(':')[0]), ['info', 'debug']);
    });

    it('does not use another admin if the selected one does not exist', async () => {
        // only an app key of iobroker.pro allows admin
        adapter.config.apikey = '@pro_test';
        adapter.config.allowAdmin = 'admin.7';
        adapter.config.cloudUrl = `http://127.0.0.1:${cloudPort}/?iobroker.pro`;
        await start();
        assert.equal(adapter.adminServer, null);
        assert.equal((await get('/admin/index.html')).status, 404);
    });

    it('logs the status and not the page of a failed request', async () => {
        await start();
        assert.equal((await get('/missing.html')).status, 404);
        assert.deepEqual(
            adapter.logs.filter(text => text.includes('missing.html')),
            [`debug: Cannot request web pages "http://127.0.0.1:${webPort}/missing.html": 404`],
        );
    });
});
