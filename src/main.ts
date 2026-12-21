import { Adapter, type AdapterOptions, Credentials } from '@iobroker/adapter-core'; // Get common this utils
import SocketCloud from './lib/socketCloud';
import { CloudSshTunnel } from './lib/sshTunnel';
import { APP_KEY_TIMEOUT, appKeyRetryDelay, failureReason, isTemporaryError } from './lib/appKey';
import { healthFindings, type CloudTarget, type HealthFinding } from './lib/health';
import {
    type CloudSocket,
    createCloudSocket,
    DEFAULT_URL_NET,
    DEFAULT_URL_PRO,
    isProUrl,
    pongTimeout,
    sentBytes,
    toHttpUrl,
} from './lib/cloudSocket';
import axios from 'axios';

import Ws from 'ws';
import * as Net from 'node:net';

declare global {
    // @ts-expect-error
    var WebSocket: typeof Ws;
}

// @ts-expect-error Give to socket.io 1.7 the old ws lib and not the Node.js `undici`
global.WebSocket = Ws;

import type { Socket as SocketClient } from '@iobroker/ws-server';
import type { CloudAdapterConfig } from './types';

const TEXT_PING_TIMEOUT = 'Ping timeout';

/**
 * The two indicators a visu app reports, and how long each may go unheard.
 *
 * They answer different questions and used to be one: `alive` says the device still reports at all,
 * which the apps now do from background rounds every 15 minutes, so it has to outlive a round that
 * a doze window delayed. `onScreen` says the visualization is in front of the user, refreshed every
 * 45 seconds while it is. The device's `statusStates.onlineId` points at `alive`, so that is what
 * the online dot follows.
 */
const ALIVE_NAME = 'If the device still reports';
const ON_SCREEN_NAME = 'If the visualization is open on screen';
const ALIVE_EXPIRE = 40 * 60;
const ON_SCREEN_EXPIRE = 120;

/** The name `alive` carried while it only ever meant "the app is on screen". */
const OUTDATED_ALIVE_NAME = 'If app is running and connected';
/** The start of the error when the server rejects user name or password (401) */
const LOGIN_REJECTED = 'Invalid user name or password or server';

/** The report one of the "Test ..." buttons in the settings answers with */
interface CheckReport {
    add: (level: 'OK' | 'INFO' | 'WARN' | 'FAIL', text: string, hint?: string) => void;
    isOk: () => boolean;
    lines: string[];
}

export class CloudAdapter extends Adapter {
    declare config: CloudAdapterConfig;
    private redirectRunning = false; // is redirect in progress?
    private socket: CloudSocket | null = null;
    /** Failed requests for the app-key in a row (no network, server down) */
    private appKeyAttempts = 0;
    private ioSocket: SocketCloud | null = null;
    private sshTunnel: CloudSshTunnel | null = null;
    private sshAvailable = false;

    private pingTimer: NodeJS.Timeout | null = null;
    /** `sentBytes()` when the last ping went out */
    private sentAtPing = 0;
    /** `sentBytes()` when the ping went out that got the last pong: all before it has reached the cloud */
    private sentAtAnsweredPing = 0;
    private cloudConnected = false;
    private connectTimer: NodeJS.Timeout | null = null;
    private uuid: string | null = null;
    private waiting = false;
    private apikey = '';
    private server: string | null = 'http://localhost:8082';
    private adminServer: string | null = 'http://localhost:8081';
    private lovelaceServer: string | null = 'http://localhost:8091';
    /** The socket of the jarvis instance, e.g. `ws://127.0.0.1:8400`; null without one */
    private jarvisServer: string | null = null;
    private webSupportsConfig = false;
    /** The `defaultUser` of the instances the cloud forwards to */
    private readonly instanceUsers: { web?: string; admin?: string; lovelace?: string } = {};
    private checkedNames: Set<string> = new Set();
    private objCache: Record<string, ioBroker.Object | false> = {};
    private login: string = '';
    private password: string = '';
    private unsubscribeCredentials: (() => Promise<void>) | null = null;
    /** The server rejected user name or password: the adapter does not connect. Reported to the system health of admin */
    private loginRejected = false;
    /** main() is done with the settings and connects: from now on the instances it forwards to are checked for admin */
    private connecting = false;

    private timeouts: {
        terminate: NodeJS.Timeout | null;
        onCloudWait: NodeJS.Timeout | null;
        detectDisconnect: NodeJS.Timeout | null;
        redirect: NodeJS.Timeout | null;
        onCloudStop: NodeJS.Timeout | null;
        createAppKey: NodeJS.Timeout | null;
        readAppKey: NodeJS.Timeout | null;
    } = {
        terminate: null,
        onCloudWait: null,
        detectDisconnect: null,
        redirect: null,
        onCloudStop: null,
        createAppKey: null,
        readAppKey: null,
    };

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'cloud',
            unload: callback => this.onUnload(callback),
            message: obj => this.onMessage(obj),
            stateChange: (id: string, state: ioBroker.State | null | undefined) => this.onStateChange(id, state),
            ready: () => this.main(),
            objectChange: (id: string, obj: ioBroker.Object | null | undefined): void => this.onObjectChange(id, obj),
        });

        this.on('log', obj => {
            if (this.apikey?.startsWith('@pro_')) {
                this.ioSocket?.send(this.socket as any as SocketClient, 'log', obj);
            }
        });
    }

    onUnload(callback: () => void): void {
        if (this.unsubscribeCredentials) {
            void this.unsubscribeCredentials().catch(() => undefined);
            this.unsubscribeCredentials = null;
        }
        if (this.connectTimer) {
            clearInterval(this.connectTimer);
            this.connectTimer = null;
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }

        Object.keys(this.timeouts).forEach(tm => {
            if ((this.timeouts as Record<string, NodeJS.Timeout | null>)[tm]) {
                clearTimeout((this.timeouts as Record<string, NodeJS.Timeout>)[tm]);
                (this.timeouts as Record<string, NodeJS.Timeout | null>)[tm] = null;
            }
        });

        this.sshTunnel?.destroy();
        this.sshTunnel = null;

        try {
            this.socket?.close();
            this.ioSocket = null;
        } catch {
            // ignore
        }
        callback();
    }

    onObjectChange(id: string, obj: ioBroker.Object | null | undefined): void {
        if (Credentials?.CREDENTIALS_PREFIX && id.startsWith(Credentials.CREDENTIALS_PREFIX)) {
            // handled by subscribeCredentials; credential objects must never be forwarded to the cloud
            return;
        }
        if (id === this.config.instance) {
            this.webSupportsConfig = obj?.common.version.split('.')[0] >= '7';
            const _server = this.getConnectionString(obj as ioBroker.InstanceObject | null | undefined, 'web');
            if (_server !== this.server) {
                this.server = _server;
                this.log.info(`Reconnect because web instance ${obj?.common?.enabled ? 'started' : 'stopped'}`);
                this.startConnect(true);
            } else {
                this.reconnectOnNewSocketUser('web', obj);
            }
        } else if (id === this.config.allowAdmin) {
            const _adminServer = this.getConnectionString(obj as ioBroker.InstanceObject | null | undefined, 'admin');
            if (_adminServer !== this.adminServer) {
                this.adminServer = _adminServer;
                this.log.info(`Reconnect because admin instance ${obj?.common?.enabled ? 'started' : 'stopped'}`);
                this.startConnect(true);
            } else {
                this.reconnectOnNewSocketUser('admin', obj);
            }
        } else if (id === this.config.lovelace) {
            const _lovelaceServer = this.getConnectionString(
                obj as ioBroker.InstanceObject | null | undefined,
                'lovelace',
            );
            if (_lovelaceServer !== this.lovelaceServer) {
                this.lovelaceServer = _lovelaceServer;
                this.log.info(`Reconnect because lovelace instance ${obj?.common?.enabled ? 'started' : 'stopped'}`);
                this.startConnect(true);
            } else {
                this.reconnectOnNewSocketUser('lovelace', obj);
            }
        } else if (id === this.config.jarvis) {
            // no reconnect: the next browser of jarvis goes to the new address
            const _jarvisServer = this.getJarvisConnection(obj as ioBroker.InstanceObject | null | undefined);
            if (_jarvisServer !== this.jarvisServer) {
                this.jarvisServer = _jarvisServer;
                this.log.info(`jarvis instance ${_jarvisServer ? `on ${_jarvisServer}` : 'is not available'}`);
                this.ioSocket?.setJarvisServer(_jarvisServer);
            }
        }

        this.ioSocket?.send(this.socket as any as SocketClient, 'objectChange', id, obj);
    }

    /**
     * Makes sure one of the two indicators exists, and corrects a name this adapter itself wrote.
     *
     * A tree created by an earlier version has `alive` under a name that promised more than it
     * delivered. It is corrected here - but only while it is still the text this adapter wrote,
     * never one the user picked.
     *
     * An indicator the app reported before this adapter knew it was created from the first value
     * the app sent - mostly `"true"` - so as a `string`, and every boolean written to it is refused
     * by the controller. The type is not the user's to pick, so it is always corrected.
     */
    private async ensureIndicator(id: string, name: string, role: string): Promise<void> {
        const obj = await this.getObjectAsync(id);
        if (!obj) {
            await this.setObjectAsync(id, {
                type: 'state',
                common: { name, write: false, read: true, type: 'boolean', role },
                native: {},
            });
            return;
        }
        let changed = false;
        if (obj.common?.name === OUTDATED_ALIVE_NAME && name !== obj.common.name) {
            obj.common.name = name;
            changed = true;
        }
        if (obj.common && obj.common.type !== 'boolean') {
            obj.common.type = 'boolean';
            // the role of the generic path is replaced, one the user picked is kept
            if (!obj.common.role || obj.common.role === 'state') {
                obj.common.role = role;
            }
            changed = true;
        }
        if (changed) {
            await this.setObjectAsync(id, obj);
        }
    }

    /**
     * The user the commands on the socket of the cloud run as.
     *
     * All clients of the cloud share this one socket, and nothing tells a client of the web instance from one of
     * admin, so there can be only one user. The web instance decides, as it is what the cloud shows. Without a web
     * instance the socket serves the instance that is left. Lovelace has a connection of its own and is not limited
     * by this user. No instance at all leaves the choice to the socket classes, which take admin.
     */
    private get socketUser(): string | undefined {
        return this.instanceUsers.web || this.instanceUsers.admin || this.instanceUsers.lovelace;
    }

    /**
     * The user a web server runs its requests as, if they are not authenticated - and the requests of the cloud are not.
     *
     * @param obj the object of the instance
     */
    private static getInstanceUser(obj: ioBroker.Object | null | undefined): string | undefined {
        if (!obj?.native) {
            return undefined;
        }
        // The web servers take admin if nothing is defined
        const user: string = obj.native.defaultUser || 'admin';
        return user.startsWith('system.user.') ? user : `system.user.${user}`;
    }

    /**
     * The rights of a socket are calculated when it connects, so a new user requires a new connection.
     *
     * @param name which instance changed
     * @param obj the new object of this instance
     */
    private reconnectOnNewSocketUser(
        name: 'web' | 'admin' | 'lovelace',
        obj: ioBroker.Object | null | undefined,
    ): void {
        const before = this.socketUser;
        this.instanceUsers[name] = CloudAdapter.getInstanceUser(obj);
        if (before !== this.socketUser) {
            this.log.info(`Reconnect because commands from the cloud must now run as ${this.socketUser}`);
            this.startConnect(true);
        }
    }

    async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (id.endsWith('remote.command')) {
            // this is the command from the app in form {"deviceName": "some.id", "value": "value", "name": "valueName"}, like {"deviceName": "samsung", "value": "123.1;23.12", "valueName": "currentLocation"}
            if (state?.val) {
                try {
                    const data = JSON.parse(state.val as string);
                    if (data.deviceName && data.name) {
                        const deviceId = `devices.${data.deviceName}`;
                        const id = `${deviceId}.${data.name}`;
                        if (!this.checkedNames.has(deviceId)) {
                            // ensure that device channel exists
                            const channelObj = await this.getObjectAsync(deviceId);
                            if (!channelObj) {
                                await this.setObjectAsync(deviceId, {
                                    type: 'device',
                                    common: {
                                        name: data.deviceName,
                                        statusStates: {
                                            onlineId: `${this.namespace}.devices.${data.deviceName}.alive`,
                                        },
                                    },
                                    native: {},
                                });
                            }
                            // Both indicators are ensured on their own rather than only for a
                            // device that is new: a tree from an earlier version has a device but
                            // no `onScreen`, and its `alive` still carries the old name.
                            await this.ensureIndicator(`${deviceId}.alive`, ALIVE_NAME, 'indicator.reachable');
                            await this.ensureIndicator(`${deviceId}.onScreen`, ON_SCREEN_NAME, 'indicator');
                            if (!channelObj) {
                                await this.setStateAsync(`${deviceId}.alive`, {
                                    val: true,
                                    ack: true,
                                    expire: ALIVE_EXPIRE,
                                });
                            }
                            this.checkedNames.add(deviceId);
                        }
                        // set state with value
                        if (!this.checkedNames.has(id)) {
                            // ensure that state exists
                            const stateObj = await this.getObjectAsync(id);
                            if (!stateObj) {
                                const obj: ioBroker.StateObject = {
                                    _id: `${this.namespace}.${id}`,
                                    type: 'state',
                                    common: {
                                        name: data.name,
                                        type: typeof data.value as ioBroker.CommonType,
                                        read: true,
                                        write: false,
                                        role: 'state',
                                    },
                                    native: {},
                                };
                                if (data.name === 'batteryState') {
                                    obj.common.states = { 0: 'unknown', 1: 'unplugged', 2: 'charging', 3: 'full' };
                                    obj.common.type = 'number';
                                } else if (data.name === 'batteryLevel') {
                                    obj.common.role = 'battery';
                                    obj.common.unit = '%';
                                    obj.common.min = 0;
                                    obj.common.max = 100;
                                    obj.common.type = 'number';
                                } else if (data.name === 'brightness') {
                                    obj.common.role = 'level.brightness';
                                    obj.common.unit = '%';
                                    obj.common.min = 0;
                                    obj.common.max = 100;
                                    obj.common.type = 'number';
                                }

                                await this.setObjectAsync(id, obj);
                            }
                            if (data.name === 'currentLocation') {
                                // add just location for vis: "longitude;latitude"
                                const stateObj = await this.getObjectAsync(`${deviceId}.position`);
                                if (!stateObj) {
                                    const obj: ioBroker.StateObject = {
                                        _id: `${this.namespace}.${deviceId}.position`,
                                        type: 'state',
                                        common: {
                                            name: data.name,
                                            type: 'string',
                                            read: true,
                                            write: false,
                                            role: 'value.gps',
                                        },
                                        native: {},
                                    };
                                    await this.setObjectAsync(`${deviceId}.position`, obj);
                                }
                            }
                            this.checkedNames.add(id);
                        }

                        if (data.name === 'alive' || data.name === 'onScreen') {
                            // `alive` waits for a background round, which comes every 15 minutes
                            // and may arrive late out of a doze window; `onScreen` waits for the
                            // foreground heartbeat, which comes every 45 seconds.
                            await this.setStateAsync(`${deviceId}.${data.name}`, {
                                val:
                                    data.value === true ||
                                    data.value === 'true' ||
                                    data.value === '1' ||
                                    data.value === 1,
                                expire: data.name === 'alive' ? ALIVE_EXPIRE : ON_SCREEN_EXPIRE,
                                ack: true,
                            });
                        } else {
                            // read the object
                            this.objCache[id] ??= (await this.getObjectAsync(id)) || false;
                            if (!this.objCache[id]) {
                                this.log.error(`Object "${deviceId}.${data.name}": does not exist`);
                                return;
                            }
                            let value: ioBroker.StateValue = data.value;
                            if (this.objCache[id].common.type === 'number') {
                                value = parseFloat(data.value);
                            } else if (this.objCache[id].common.type === 'boolean') {
                                value =
                                    data.value === true ||
                                    data.value === 'true' ||
                                    data.value === 1 ||
                                    data.value === '1';
                            }

                            await this.setStateAsync(id, value, true);
                            if (data.name === 'currentLocation') {
                                try {
                                    const json = JSON.parse(data.value);
                                    await this.setStateAsync(
                                        `${deviceId}.position`,
                                        `${json?.coords?.longitude};${json?.coords?.latitude}`,
                                        true,
                                    );
                                } catch {
                                    this.log.error(`Cannot parse location: ${data.value}`);
                                }
                            }
                        }
                    } else {
                        // A report names the device and the value it belongs to. What arrives
                        // without them is no command this adapter can carry out, and dropping it in
                        // silence is what let a lost payload look like a working connection.
                        this.log.warn(`Ignored command without "deviceName"/"name": ${state.val}`);
                    }
                } catch {
                    this.log.warn(`Cannot parse command: ${state.val}`);
                }
            } else if (state && (state.val === '' || state.val === null)) {
                // The shape a lost payload takes: the request arrived, the value did not. Nothing
                // writes this state but an app reporting into it.
                this.log.warn(
                    'Received an empty command: the value of the app did not arrive. A cloud that ' +
                        'forwards a POST without reading its body does exactly that.',
                );
            }
        } else if (this.socket) {
            if (id === `${this.namespace}.services.ifttt` && state && !state.ack) {
                this.sendDataToIFTTT({
                    id: id,
                    val: state.val,
                    ack: false,
                });
            } else {
                this.ioSocket?.send(this.socket as any as SocketClient, 'stateChange', id, state);
            }
        }
    }

    private async resolveCredentials(data: {
        credentialType?: 'manual' | 'manager';
        credentialId?: string;
        login?: string;
        pass?: string;
    }): Promise<Credentials.LoginPasswordCredentials | null> {
        if (data.credentialType === 'manager') {
            if (!data.credentialId) {
                this.log.error('Credentials not provided. Please check your configuration!');
                return null;
            }
            if (!Credentials?.getCredentials) {
                this.log.error('You need js-controller 7.2 for credentials.');
                return null;
            }
            try {
                const credentials = await Credentials.getCredentials<Credentials.LoginPasswordCredentials>(
                    this,
                    data.credentialId,
                );
                return { login: credentials.values.login, password: credentials.values.password };
            } catch (error) {
                this.log.error(
                    `Cannot read credentials "${data.credentialId}": ${error instanceof Error ? error.message : String(error)}`,
                );
                return null;
            }
        }
        return { login: data.login || this.login, password: data.pass || this.password };
    }

    async readVisuAppInstructions(data: {
        login: string;
        pass: string;
        instance: string;
        credentialId: string;
        credentialType: 'manual' | 'manager';
    }): Promise<{ qrCode?: string; error?: string }> {
        let webObj: ioBroker.InstanceObject | null | undefined = null;

        if (!data.instance) {
            // First get the web server instance
            const instancesRecord = await this.getObjectViewAsync('system', 'instance', {
                startkey: 'system.adapter.web.',
                endkey: 'system.adapter.web.\u9999',
            });
            const instances = instancesRecord.rows.map(instance => instance.value);
            for (let i = 0; i < instances.length; i++) {
                const inst = instances[i];
                if (inst.common.enabled) {
                    webObj = inst;
                    break;
                }
            }
            // If no enabled instance found, take first one
            if (webObj === null && instances.length) {
                webObj = instances[0];
            }
        } else {
            webObj = (await this.getForeignObjectAsync(`system.adapter.${data.instance}`)) as
                | ioBroker.InstanceObject
                | null
                | undefined;
        }

        if (webObj) {
            const native = webObj.native as
                | { bind?: string; port: string | number; auth?: boolean; secure: boolean }
                | undefined;
            const addresses: string[] = [];
            if (native?.bind === '0.0.0.0') {
                // Read the host information from system configuration
                const hostConfig = await this.getForeignObjectAsync(`system.host.${webObj?.common.host}`);
                if (hostConfig?.native?.hardware?.networkInterfaces) {
                    // List all IP4 external interfaces
                    const interfaces = hostConfig.native.hardware.networkInterfaces;
                    Object.keys(interfaces).forEach(ifName => {
                        interfaces[ifName]?.forEach((iface: any) => {
                            if (iface.family === 'IPv4' && !iface.internal) {
                                addresses.push(`${iface.address}/${iface.netmask}`);
                            }
                        });
                    });
                }
            } else {
                addresses.push(native?.bind as string);
            }

            if (native?.auth && native?.secure) {
                return { error: 'error_ssl' };
            }

            const credentials = await this.resolveCredentials(data);
            if (!credentials) {
                return { error: 'error_credentials' };
            }

            const text = `iotConfig|port:${native?.port}|ips:${addresses.join(',')}|cu:${credentials.login}|cp:${credentials.password}|https:${!!native?.secure}|auth:${!!native?.auth}`;
            // Convert to base64
            const base64 = btoa(text);

            return { qrCode: base64 };
        }
        return { error: 'error_no_web' };
    }

    /**
     * Is an SSH server reachable on this machine? A plain TCP probe to `host:port` (default `127.0.0.1:22`),
     * which is what the remote shell actually needs - a listening sshd the cloud tunnel can reach.
     *
     * @param host host to probe
     * @param port port to probe
     * @param timeout how long to wait before giving up, in ms
     */
    probeSsh(host = '127.0.0.1', port = 22, timeout = 1500): Promise<boolean> {
        return new Promise(resolve => {
            const socket = new Net.Socket();
            let done = false;
            const finish = (ok: boolean): void => {
                if (!done) {
                    done = true;
                    socket.destroy();
                    resolve(ok);
                }
            };
            socket.setTimeout(timeout);
            socket.once('connect', () => finish(true));
            socket.once('timeout', () => finish(false));
            socket.once('error', () => finish(false));
            try {
                socket.connect(port, host);
            } catch {
                finish(false);
            }
        });
    }

    /** Probe SSH and publish the result in `info.sshAvailable`, so the admin GUI can react to it. */
    async checkSshAvailability(): Promise<boolean> {
        const available = await this.probeSsh();
        this.sshAvailable = available;
        await this.setStateAsync('info.sshAvailable', available, true);
        this.log.debug(`SSH server on 127.0.0.1:22 is ${available ? 'reachable' : 'not reachable'}`);
        return available;
    }

    async onMessage(obj: ioBroker.Message): Promise<void> {
        if (obj) {
            switch (obj.command) {
                case 'ifttt':
                    this.sendDataToIFTTT(obj.message);
                    break;

                case 'getIFTTTLink':
                    if (typeof obj.message === 'string') {
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, 'invalid config', obj.callback);
                        }
                        return;
                    }
                    if (obj.message.useCredentials) {
                        const credentials = await this.resolveCredentials(obj.message);
                        if (!credentials) {
                            if (obj.callback) {
                                this.sendTo(obj.from, obj.command, 'invalid credentials', obj.callback);
                            }
                            return;
                        }

                        this._readAppKeyFromCloud(
                            obj.message.server,
                            credentials.login,
                            credentials.password,
                            (err, key) => {
                                const text = err || `https://${obj.message.server}/ifttt/${key}`;
                                if (obj.callback) {
                                    this.sendTo(obj.from, obj.command, text, obj.callback);
                                }
                            },
                        );
                    } else {
                        const text = `https://${obj.message.apikey.startsWith('@pro_') ? 'iobroker.pro' : 'iobroker.net'}/ifttt/${obj.message.apikey}`;
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, text, obj.callback);
                        }
                    }
                    break;

                case 'getServiceLink':
                    if (typeof obj.message === 'string') {
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, 'invalid config', obj.callback);
                        }
                        return;
                    }

                    if (obj.message.useCredentials) {
                        const credentials = await this.resolveCredentials(obj.message);
                        if (!credentials) {
                            if (obj.callback) {
                                this.sendTo(obj.from, obj.command, 'invalid credentials', obj.callback);
                            }
                            return;
                        }
                        this._readAppKeyFromCloud(
                            obj.message.server,
                            credentials.login,
                            credentials.password,
                            (err, key) => {
                                const text = err || `https://${obj.message.server}/service/custom_<NAME>/${key}/<data>`;
                                if (obj.callback) {
                                    this.sendTo(obj.from, obj.command, text, obj.callback);
                                }
                            },
                        );
                    } else {
                        const text = `https://${obj.message.apikey.startsWith('@pro_') ? 'iobroker.pro' : 'iobroker.net'}/service/custom_<NAME>/${obj.message.apikey}/<data>`;
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, text, obj.callback);
                        }
                    }
                    break;

                case 'qrCode':
                    if (typeof obj.message === 'object') {
                        const result = await this.readVisuAppInstructions(
                            obj.message as {
                                login: string;
                                pass: string;
                                instance: string;
                                credentialId: string;
                                credentialType: 'manual' | 'manager';
                            },
                        );
                        if (obj.callback) {
                            this.sendTo(obj.from, obj.command, result.error ? result : result.qrCode, obj.callback);
                        }
                    }
                    break;

                case 'cmdStdout':
                case 'cmdStderr':
                case 'cmdExit':
                case 'getHostInfo':
                    // send it to the cloud
                    this.ioSocket?.send(
                        this.socket as any as SocketClient,
                        obj.command,
                        obj.message.id,
                        obj.message.data,
                    );
                    break;

                case 'tts': {
                    if (obj.callback) {
                        const params = {
                            text: typeof obj.message === 'object' ? obj.message.text : obj.message,
                            apiKey: this.apikey,
                            textType: obj.message.textType || 'text',
                            voiceId: obj.message.voiceId || 'Marlene',
                            engine: obj.message.engine,
                        };

                        axios
                            .post(
                                `${toHttpUrl(this.config.cloudUrl).replace(/:(\d+)$/, ':3001')}/api/v1/polly`,
                                params,
                                {
                                    headers: {
                                        'Content-Type': 'application/json',
                                    },
                                    responseType: 'arraybuffer',
                                },
                            )
                            .then(response => {
                                if (obj.callback) {
                                    if (response.data) {
                                        const base64 = Buffer.from(response.data, 'binary').toString('base64');
                                        this.sendTo(obj.from, obj.command, { base64 }, obj.callback);
                                    } else {
                                        this.sendTo(obj.from, obj.command, { error: 'no data' }, obj.callback);
                                    }
                                }
                            })
                            .catch(e => {
                                if (obj.callback) {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: (e.response && e.response.data) || e.toString() },
                                        obj.callback,
                                    );
                                }
                            });
                    }
                    break;
                }

                case 'getSshStatus': {
                    // Answers the `textSendTo` control in the admin GUI: a fresh probe, rendered as a
                    // coloured status line so the user sees whether the remote shell can reach an sshd.
                    const available = await this.checkSshAvailability();
                    const text = available
                        ? 'SSH server reachable on 127.0.0.1:22'
                        : 'No SSH server found on 127.0.0.1:22 - install/enable one to use the remote shell';
                    if (obj.callback) {
                        this.sendTo(
                            obj.from,
                            obj.command,
                            { text, style: { color: available ? '#4caf50' : '#f44336' } },
                            obj.callback,
                        );
                    }
                    break;
                }

                case 'testWeb':
                case 'testAdmin':
                case 'testLovelace':
                case 'testAura': {
                    // Answers the "Test ..." buttons: the report opens in a copy dialog, so the user can
                    // paste it into a forum post or an issue as it is.
                    const message = obj.message && typeof obj.message === 'object' ? obj.message : {};
                    const instance = typeof obj.message === 'string' ? obj.message : message.instance;
                    let result: { ok: boolean; report: string };
                    let name: string;
                    if (obj.command === 'testWeb') {
                        name = 'Web';
                        result = await this.testWeb(instance);
                    } else if (obj.command === 'testAdmin') {
                        name = 'Admin';
                        result = await this.testProInstance('admin', instance, !!message.pro);
                    } else if (obj.command === 'testLovelace') {
                        name = 'Lovelace';
                        result = await this.testProInstance('lovelace', instance, !!message.pro);
                    } else {
                        name = 'Aura';
                        result = await this.testAura(instance);
                    }
                    const { ok, report } = result;
                    if (obj.callback) {
                        this.sendTo(
                            obj.from,
                            obj.command,
                            {
                                copyDialog: {
                                    title: `${name} is ${ok ? 'reachable' : 'not reachable'}`,
                                    text: report,
                                    type: 'text',
                                },
                            },
                            obj.callback,
                        );
                    }
                    break;
                }

                case 'getHealth':
                    // the system health of admin: from the settings and the instance objects, without asking the cloud
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, await this.getHealthFindings(), obj.callback);
                    }
                    break;

                default:
                    this.log.warn(`Unknown command_: ${obj.command}`);
                    break;
            }
        }
    }

    /** What cloud reports to the system health of admin, see lib/health.ts */
    private async getHealthFindings(): Promise<HealthFinding[]> {
        const targets: CloudTarget[] = [];
        if (this.connecting) {
            const selected: [CloudTarget['name'], string | false][] = [
                ['web', this.config.instance],
                ['admin', this.config.allowAdmin],
                ['lovelace', this.config.lovelace],
            ];
            for (const [name, instance] of selected) {
                const obj = instance
                    ? ((await this.getForeignObjectAsync(instance).catch(() => null)) as
                          | ioBroker.InstanceObject
                          | null
                          | undefined)
                    : null;
                targets.push({ name, instance, obj: obj || null });
            }
        }
        return healthFindings({
            loginRejected: this.loginRejected,
            server: this.config.server,
            host: this.host || '',
            targets,
        });
    }

    getConnectionString(
        obj: ioBroker.InstanceObject | null | undefined,
        name: 'lovelace' | 'web' | 'admin',
    ): string | null {
        let conn = null;
        if (obj?.common && obj.native) {
            if (obj.native.auth) {
                this.log.error(
                    `Cannot activate ${obj._id.replace('system.adapter.', '')} for cloud, because authentication is enabled. Please create extra instance for cloud`,
                );
                return conn;
            } else if (obj.native.secure) {
                this.log.error(
                    `Cannot activate ${obj._id.replace('system.adapter.', '')} for cloud, because HTTPs is enabled. Please create extra instance for cloud`,
                );
                return conn;
            } else if (!obj.common.enabled) {
                this.log.warn(
                    `Instance ${obj._id.replace('system.adapter.', '')} not enabled. Please enable adapter instance for cloud`,
                );
                return conn;
            }
            conn = `http${obj.native.secure ? 's' : ''}://`;
            // todo if run on other host
            conn += !obj.native.bind || obj.native.bind === '0.0.0.0' ? '127.0.0.1' : obj.native.bind;
            conn += `:${obj.native.port}`;
        } else {
            conn = null;
            this.log.error(`Unknown instance for ${name} "${obj?._id || ''}"`);
        }
        return conn;
    }

    /**
     * Where the socket of a jarvis instance is reached: its socket port - 8400 + the number of the instance when
     * jarvis detects it itself - with TLS if jarvis has its certificates. jarvis listens on all addresses.
     *
     * @param obj the object of the jarvis instance
     */
    getJarvisConnection(obj: ioBroker.InstanceObject | null | undefined): string | null {
        if (!obj?.common || !obj.native) {
            this.log.error(`Unknown instance for jarvis "${obj?._id || ''}"`);
            return null;
        }
        if (!obj.common.enabled) {
            this.log.warn(
                `Instance ${obj._id.replace('system.adapter.', '')} not enabled. Please enable adapter instance for cloud`,
            );
            return null;
        }
        const defaultPort = 8400 + (parseInt(obj._id.split('.').pop() || '0', 10) || 0);
        const port = obj.native.autoDetect === true ? defaultPort : parseInt(obj.native.socketPort, 10) || defaultPort;
        const secure = !!obj.native.socketSecure && !!obj.native.certPublic && !!obj.native.certPrivate;
        return `${secure ? 'wss' : 'ws'}://127.0.0.1:${port}`;
    }

    /**
     * Starts the report of one of the "Test ..." buttons. The lines follow the format of aura's own
     * backend check, so a user can paste either one into a forum post the same way.
     */
    private static createCheckReport(): CheckReport {
        const lines: string[] = [];
        let ok = true;
        return {
            add: (level, text, hint): void => {
                if (level === 'FAIL') {
                    ok = false;
                }
                lines.push(`[${level.padEnd(4)}] ${text}`);
                if (hint) {
                    lines.push(`         → ${hint}`);
                }
            },
            isOk: () => ok,
            lines,
        };
    }

    private finishCheckReport(title: string, okText: string, report: CheckReport): { ok: boolean; report: string } {
        const ok = report.isOk();
        const header = `${title} — ${ok ? okText : 'Something is wrong — see FAIL below.'}\ncloud ${this.version}, ${new Date().toLocaleString()}\n`;
        return { ok, report: `${header}\n${report.lines.join('\n')}` };
    }

    /**
     * Checks that the cloud can use a web, admin or lovelace instance: it exists, runs on the host of
     * this adapter, has neither authentication nor HTTPS (the cloud requests it locally by plain
     * HTTP), is enabled and runs. Every problem found is reported, not only the first one, so the
     * user can fix all of them in one go.
     *
     * @param report the report to write into
     * @param instance the instance as selected in the settings, e.g. `web.0`
     * @param name which kind of instance it is
     * @returns the address of the instance, or null if the cloud cannot use it
     */
    private async checkCloudInstance(
        report: CheckReport,
        instance: string | false | undefined,
        name: 'web' | 'admin' | 'lovelace',
    ): Promise<string | null> {
        const label = name[0].toUpperCase() + name.substring(1);
        let id = instance || '';
        if (id && !id.startsWith('system.adapter.')) {
            id = `system.adapter.${id}`;
        }
        const shortName = id.replace('system.adapter.', '');
        if (!id) {
            report.add('FAIL', `No ${name} instance selected`, `Select the ${name} instance in the cloud settings.`);
            return null;
        }
        const obj = (await this.getForeignObjectAsync(id).catch(() => null)) as
            | ioBroker.InstanceObject
            | null
            | undefined;
        if (!obj?.common) {
            report.add('FAIL', `${label} instance ${shortName} does not exist`);
            return null;
        }

        let usable = true;
        // getConnectionString() addresses the instance as 127.0.0.1 (or its bind address) - that is
        // the host of this adapter, so an instance on another host is never reached.
        if (obj.common.host && obj.common.host !== this.host) {
            usable = false;
            const bind = obj.native.bind as string | undefined;
            const onlyLocal = bind === '127.0.0.1' || bind === 'localhost' || bind === '::1';
            report.add(
                'FAIL',
                `${label} instance ${shortName} runs on host "${obj.common.host}", the cloud adapter on "${this.host}"`,
                `The cloud requests it at ${!bind || bind === '0.0.0.0' ? '127.0.0.1' : bind}:${obj.native.port} on its own host. Move one of them, so that both run on the same host${
                    onlyLocal ? ` - besides, ${shortName} listens only on localhost of "${obj.common.host}"` : ''
                }.`,
            );
        }
        if (obj.native.auth) {
            usable = false;
            report.add(
                'FAIL',
                `${label} instance ${shortName} has authentication enabled`,
                `Create an extra ${name} instance without authentication for the cloud.`,
            );
        }
        if (obj.native.secure) {
            usable = false;
            report.add(
                'FAIL',
                `${label} instance ${shortName} uses HTTPS`,
                `Create an extra ${name} instance without HTTPS for the cloud.`,
            );
        }
        if (!obj.common.enabled) {
            usable = false;
            report.add('FAIL', `${label} instance ${shortName} is not enabled`, `Enable the ${name} instance.`);
        } else {
            const alive = await this.getForeignStateAsync(`${id}.alive`).catch(() => null);
            if (!alive?.val) {
                usable = false;
                report.add(
                    'FAIL',
                    `${label} instance ${shortName} is enabled, but not running`,
                    `Check the log of the ${name} instance.`,
                );
            }
        }
        if (!usable) {
            return null;
        }

        const server = this.getConnectionString(obj, name);
        report.add('OK', `${label} instance ${shortName} (${obj.common.version}) runs on ${server}`);
        return server;
    }

    /**
     * Requests a page the way the cloud does and then the script bundle it loads - without the
     * bundle the page stays blank, even though it answered.
     *
     * @param report the report to write into
     * @param url the page, e.g. `http://127.0.0.1:8082/aura/index.html`
     * @param what how the page is called in the report
     * @param hint what to do if the page or its bundle is missing
     */
    private async checkCloudPage(report: CheckReport, url: string, what: string, hint: string): Promise<void> {
        let html: string;
        try {
            const response = await axios.get(url, {
                responseType: 'text',
                timeout: 5000,
                validateStatus: status => status < 500,
            });
            html = typeof response.data === 'string' ? response.data : '';
            if (response.status !== 200 || !html.includes('<html')) {
                report.add('FAIL', `${what} is not delivered: ${url} (HTTP ${response.status})`, hint);
                return;
            }
        } catch (e) {
            report.add('FAIL', `Cannot request ${url}: ${e.code || e.message}`, 'Nothing listens there.');
            return;
        }
        report.add('OK', `${what} is delivered: ${url}`);

        // the socket scripts are generated by the instance itself, they say nothing about the files
        const script = [...html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)]
            .map(m => m[1])
            .find(src => !src.includes('_socket/') && !src.includes('socket.io'));
        if (!script) {
            return;
        }
        const bundleUrl = new URL(script, url).href;
        if (!bundleUrl.startsWith(new URL(url).origin)) {
            return;
        }
        const bundle = await axios
            .head(bundleUrl, { timeout: 5000, validateStatus: () => true })
            .catch(e => ({ status: e.code || 'no response' }));
        if (bundle.status === 200) {
            report.add('OK', 'Its script bundle is delivered as well');
        } else {
            report.add('FAIL', `Its script bundle ${bundleUrl} is not delivered (${bundle.status})`, hint);
        }
    }

    /**
     * Checks whether the web instance answers the cloud. Everything besides admin and lovelace -
     * vis, vis-2, aura, ... - reaches the cloud through it.
     *
     * @param webInstance the web instance selected in the settings (may not be saved yet), e.g. `web.0`
     */
    async testWeb(webInstance?: string): Promise<{ ok: boolean; report: string }> {
        const report = CloudAdapter.createCheckReport();
        const server = await this.checkCloudInstance(report, webInstance || this.config.instance, 'web');
        if (server) {
            await this.checkCloudPage(
                report,
                `${server}/`,
                'The start page of web',
                'Check the log of the web instance.',
            );
        }
        return this.finishCheckReport('web cloud check', 'web can be opened via the cloud.', report);
    }

    /**
     * Checks whether the admin or lovelace instance can be opened through the cloud. Both are offered
     * only on iobroker.pro.
     *
     * @param name which of the two
     * @param instance the instance selected in the settings (may not be saved yet), e.g. `admin.0`
     * @param pro whether the settings point to iobroker.pro
     */
    async testProInstance(
        name: 'admin' | 'lovelace',
        instance?: string,
        pro?: boolean,
    ): Promise<{ ok: boolean; report: string }> {
        const report = CloudAdapter.createCheckReport();
        if (!pro) {
            report.add(
                'FAIL',
                `${name} access via the cloud is only possible with iobroker.pro`,
                'Use a pro account or an APP-KEY starting with "@pro_".',
            );
        }
        const server = await this.checkCloudInstance(report, instance, name);
        if (server) {
            await this.checkCloudPage(
                report,
                `${server}/`,
                `The ${name} page`,
                name === 'admin'
                    ? 'Check the log of the admin instance. "iobroker upload admin" restores missing files.'
                    : 'Check the log of the lovelace instance.',
            );
        }
        return this.finishCheckReport(`${name} cloud check`, `${name} can be opened via the cloud.`, report);
    }

    /**
     * Checks whether aura can be opened through the cloud.
     *
     * Like vis, aura reaches the cloud through the web instance: web publishes aura's uploaded `www`
     * folder at `/aura/`, and that is the path the cloud requests. So aura works via the cloud only
     * if an aura instance is installed and the web instance of this adapter really delivers
     * `/aura/` - the page and its bundle.
     *
     * @param webInstance the web instance selected in the settings (may not be saved yet), e.g. `web.0`
     */
    async testAura(webInstance?: string): Promise<{ ok: boolean; report: string }> {
        const report = CloudAdapter.createCheckReport();
        const webName = (webInstance || this.config.instance || '').replace('system.adapter.', '');
        const server = await this.checkCloudInstance(report, webName, 'web');

        // aura instances
        const view = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.aura.',
            endkey: 'system.adapter.aura.香',
        }).catch(() => null);
        const auraInstances = (view?.rows || []).map(row => row.value).filter(obj => obj?.common);
        if (!auraInstances.length) {
            report.add('FAIL', 'No aura instance is installed', 'Install the aura adapter and create an instance.');
        }
        for (const auraObj of auraInstances) {
            const auraName = auraObj._id.replace('system.adapter.', '');
            const alive = await this.getForeignStateAsync(`${auraObj._id}.alive`).catch(() => null);
            if (!auraObj.common.enabled) {
                report.add('WARN', `${auraName} (${auraObj.common.version}) is not enabled`);
            } else if (!alive?.val) {
                report.add('WARN', `${auraName} (${auraObj.common.version}) is enabled, but not running`);
            } else {
                report.add(
                    'OK',
                    `${auraName} (${auraObj.common.version}) runs, own frontend on port ${auraObj.native.port}`,
                );
            }

            // Aura's own server talks to this web instance for its data; through the cloud the page
            // comes from the web instance above, so a different one only matters for local access.
            if (auraObj.native.webInstance) {
                if (webName && auraObj.native.webInstance !== webName) {
                    report.add(
                        'INFO',
                        `${auraName} uses ${auraObj.native.webInstance} as backend, the cloud uses ${webName}`,
                        'Both work, but aura shows the same data only if both serve the same ioBroker.',
                    );
                }
            } else {
                report.add(
                    'INFO',
                    `${auraName} detects its web instance automatically (socket port ${auraObj.native.socketPort})`,
                );
            }

            if (
                typeof auraObj.native.backendCheckReport === 'string' &&
                auraObj.native.backendCheckReport.includes('[FAIL]')
            ) {
                report.add(
                    'WARN',
                    `The last backend check of ${auraName} found a problem:`,
                    auraObj.native.backendCheckReport.split('\n').join('\n           '),
                );
            }
        }

        // aura served by the web instance - exactly the path the cloud requests
        if (server && auraInstances.length) {
            await this.checkCloudPage(
                report,
                `${server}/aura/index.html`,
                'aura',
                'The www folder of aura is not uploaded. Run "iobroker upload aura" and restart the web instance.',
            );
        }

        return this.finishCheckReport('aura cloud check', 'aura can be opened via the cloud.', report);
    }

    sendDataToIFTTT(
        obj?:
            | { key?: string; event: string; value1?: any; value2?: any; value3?: any }
            | { key?: string; val: string | number | boolean | null; id?: string; ack?: boolean },
    ): void {
        if (!obj) {
            this.log.warn('No data to send to IFTTT');
            return;
        }
        if (!this.config.iftttKey && (typeof obj !== 'object' || !obj.key)) {
            this.log.warn('No IFTTT key is defined');
            return;
        }
        if (typeof obj !== 'object') {
            this.ioSocket?.send(this.socket as any as SocketClient, 'ifttt', {
                id: `${this.namespace}.services.ifttt`,
                key: this.config.iftttKey,
                val: obj,
            });
        } else if ((obj as { key?: string; event: string; value1?: any; value2?: any; value3?: any }).event) {
            const event: { key?: string; event: string; value1?: any; value2?: any; value3?: any } = obj as {
                key?: string;
                event: string;
                value1?: any;
                value2?: any;
                value3?: any;
            };
            this.ioSocket?.send(this.socket as any as SocketClient, 'ifttt', {
                event: event.event,
                key: event.key || this.config.iftttKey,
                value1: event.value1,
                value2: event.value2,
                value3: event.value3,
            });
        } else {
            const event: { key?: string; val: string | number | boolean | null; id?: string; ack?: boolean } = obj as {
                key?: string;
                val: string | number | boolean | null;
                id?: string;
                ack?: boolean;
            };
            if (event.val === undefined) {
                this.log.warn('No value is defined');
                return;
            }
            event.id ||= `${this.namespace}.services.ifttt`;
            this.ioSocket?.send(this.socket as any as SocketClient, 'ifttt', {
                id: event.id,
                key: event.key || this.config.iftttKey,
                val: event.val,
                ack: event.ack,
            });
        }
    }

    pingConnection = (): void => {
        if (!this.timeouts.detectDisconnect) {
            if (this.cloudConnected && this.ioSocket) {
                // what was sent before the ping has to reach the cloud first (a big answer may take long)
                this.sentAtPing = sentBytes(this.socket);
                const sent = this.sentAtPing - this.sentAtAnsweredPing;
                const timeout = pongTimeout(this.config.pingTimeout, sent);
                if (timeout > this.config.pingTimeout) {
                    this.log.debug(`Waiting up to ${timeout} ms for the pong: ${sent} bytes sent since the last one`);
                }

                // cannot use "ping" because reserved by socket.io
                this.ioSocket.send(this.socket as any as SocketClient, 'pingg');

                this.timeouts.detectDisconnect = setTimeout((): void => {
                    this.timeouts.detectDisconnect = null;
                    this.log.error(TEXT_PING_TIMEOUT);
                    this.onDisconnect(TEXT_PING_TIMEOUT);
                }, timeout);
            }
        }
    };

    checkPing(): void {
        if (this.cloudConnected) {
            if (!this.pingTimer) {
                this.sentAtAnsweredPing = sentBytes(this.socket);
                this.pingTimer = setInterval(this.pingConnection, 30000);
            }
        } else {
            if (this.pingTimer) {
                clearInterval(this.pingTimer);
                this.pingTimer = null;
            }
            if (this.timeouts.detectDisconnect) {
                clearTimeout(this.timeouts.detectDisconnect);
                this.timeouts.detectDisconnect = null;
            }
        }
    }

    async controlState(
        id: string | undefined,
        data: { id: string; val: number | boolean | string; ack?: boolean } | string | number | boolean,
    ): Promise<void> {
        id ||= 'services.ifttt';

        if (typeof data === 'object') {
            if (data.id) {
                if (data.id === `${this.namespace}.services.ifttt`) {
                    data.ack = true;
                }
                if (data.val === undefined) {
                    throw new Error('No value set');
                }
                const obj: ioBroker.StateObject = (await this.getForeignObjectAsync(data.id)) as ioBroker.StateObject;
                if (!obj?.common) {
                    throw new Error(`Unknown ID: ${data.id}`);
                } else {
                    if (typeof data.val === 'string') {
                        data.val = data.val.replace(/^@ifttt\s?/, '');
                    }
                    if (obj.common.type === 'boolean') {
                        data.val =
                            data.val === true ||
                            data.val === 'true' ||
                            data.val === 'on' ||
                            data.val === 'ON' ||
                            data.val === 1 ||
                            data.val === '1';
                    } else if (obj.common.type === 'number') {
                        data.val = parseFloat(data.val as string);
                    }

                    await this.setForeignStateAsync(data.id, data.val, data.ack);
                }
            } else if (data.val !== undefined) {
                if (typeof data.val === 'string') {
                    data.val = data.val.replace(/^@ifttt\s?/, '');
                }
                await this.setStateAsync(id, data.val, data.ack !== undefined ? data.ack : true);
            } else {
                await this.setStateAsync(id, JSON.stringify(data), true);
            }
        } else {
            if (typeof data === 'string') {
                data = data.replace(/^@ifttt\s?/, '');
            }
            await this.setStateAsync(id, data, true);
        }
    }

    async processIfttt(data: {
        id?: string;
        data: { id: string; val: number | boolean | string; ack?: boolean } | string | number | boolean;
    }): Promise<void> {
        this.log.debug(`Received IFTTT object: ${JSON.stringify(data)}`);
        let id: string | undefined;
        let dataObj:
            | { id: string; val: number | boolean | string; ack?: boolean }
            | string
            | number
            | boolean
            | undefined;
        if (typeof data === 'object' && data.id && data.data !== undefined) {
            id = data.id;
            if (typeof data.data === 'string' && data.data[0] === '{') {
                try {
                    dataObj = JSON.parse(data.data);
                } catch {
                    this.log.debug(`Cannot parse: ${data.data}`);
                }
            } else {
                dataObj = data.data;
            }
        } else if (typeof data === 'string' && data[0] === '{') {
            try {
                data = JSON.parse(data);

                if (typeof data.id === 'string') {
                    id = data.id;
                    if (data.data) {
                        dataObj = data.data;
                    } else {
                        dataObj = data as any as string;
                    }
                } else {
                    dataObj = data as any as string;
                }
            } catch {
                this.log.debug(`Cannot parse: ${JSON.stringify(data)}`);
                dataObj = data as any as string;
            }
        }
        if (dataObj === undefined) {
            dataObj = data as any as string;
        }

        if (id) {
            let obj = await this.getForeignObjectAsync(id);
            if (obj) {
                await this.controlState(id, dataObj);
            } else {
                obj = await this.getForeignObjectAsync(`${this.namespace}.services.${id}`);
                if (!obj) {
                    // create state
                    await this.setObjectAsync(`services.${id}`, {
                        type: 'state',
                        common: {
                            name: 'IFTTT value',
                            write: false,
                            role: 'state',
                            read: true,
                            type: 'mixed',
                            desc: 'Custom state',
                        },
                        native: {},
                    });
                    await this.controlState(`${this.namespace}.services.${id}`, dataObj);
                } else {
                    await this.controlState(obj._id, dataObj);
                }
            }
        } else {
            await this.controlState(undefined, dataObj);
        }
    }

    onDisconnect = (event?: string): void => {
        if (typeof event === 'string') {
            if (!this.redirectRunning) {
                this.log.info(`Connection changed: ${event}`);
            }
        } else {
            this.log.info('Connection changed: disconnect');
        }

        if (this.cloudConnected) {
            if (!this.redirectRunning) {
                this.log.info('Connection lost');
            }
            this.cloudConnected = false;
            void this.setState('info.connection', false, true);

            // clear ping timers
            this.checkPing();

            if (this.config.restartOnDisconnect && !this.redirectRunning) {
                this.log.info('Restart adapter by disconnect');
                // simulate scheduled restart
                this.timeouts.terminate = setTimeout(() => {
                    this.timeouts.terminate = null;
                    this.terminate(-100);
                }, 10000);
            } else {
                this.redirectRunning = false;
                this.startConnect();
            }
        }
    };

    onConnect = (): void => {
        if (!this.cloudConnected) {
            this.log.info('Connection changed: connect');
            this.cloudConnected = true;
            void this.setState('info.connection', this.cloudConnected, true);
            this.checkPing();
            if (this.instanceUsers.admin && this.instanceUsers.admin !== this.socketUser) {
                this.log.warn(
                    `Admin is accessible via cloud as ${this.instanceUsers.admin}, but it shares the connection with the web instance: its objects, states and files run as ${this.socketUser}`,
                );
            }
        } else {
            this.log.debug('Connection not changed: was cloudConnected');
        }

        if (this.connectTimer) {
            clearInterval(this.connectTimer);
            this.connectTimer = null;
        }
    };

    onCloudConnect = (clientId: string): void => {
        this.log.info(`User accessed from cloud: ${clientId || ''}`);
        void this.setState('info.userOnCloud', true, true);
    };

    onCloudDisconnect = (clientId: string, name: string): void => {
        this.log.info(`User disconnected from cloud: ${clientId || ''} ${name || ''}`);
        void this.setState('info.userOnCloud', false, true);
    };

    onCloudWait = (seconds?: number): void => {
        this.waiting = true;
        this.log.info(`Server asked to wait for ${seconds || 60} seconds`);
        if (this.socket) {
            this.socket.disconnect();
            this.socket.off();
            this.socket = null;
        }
        if (this.connectTimer) {
            clearInterval(this.connectTimer);
            this.connectTimer = null;
        }

        this.timeouts.onCloudWait = setTimeout(
            () => {
                this.timeouts.onCloudWait = null;
                this.waiting = false;
                this.startConnect(true);
            },
            (seconds || 60) * 1000,
        );
    };

    onCloudRedirect = async (data?: { url?: string; notSave?: boolean; reason?: string }): Promise<void> => {
        if (!data) {
            this.log.info('Received invalid redirect command from server');
            return;
        }
        if (!data.url) {
            this.log.error('Received redirect, but no URL.');
        } else if (data.notSave) {
            this.redirectRunning = true;
            this.log.info(
                `Adapter redirected temporally to "${data.url}" ${isProUrl(this.config.cloudUrl) ? 'in 30 seconds' : 'in one minute'}. Reason: ${data && data.reason ? data.reason : 'command from server'}`,
            );
            this.config.cloudUrl = data.url;
            if (this.socket) {
                this.socket.disconnect();
                this.socket.off();
            }
            this.startConnect();
        } else {
            this.log.info(
                `Adapter redirected continuously to "${data.url}". Reason: ${data?.reason ? data.reason : 'command from server'}`,
            );

            try {
                const obj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                if (obj) {
                    obj.native.cloudUrl = data.url;
                    this.timeouts.redirect = setTimeout(() => {
                        this.timeouts.redirect = null;

                        this.setForeignObject(obj._id, obj, err => {
                            if (err) {
                                this.log.error(`redirectAdapter [setForeignObject]: ${err}`);
                            }

                            this.config.cloudUrl = data.url!;
                            if (this.socket) {
                                this.socket.disconnect();
                                this.socket.off();
                            }
                            this.startConnect();
                        });
                    }, 3000);
                }
            } catch (e) {
                this.log.error(`redirectAdapter [getForeignObject]: ${e}`);
            }
        }
    };

    onCloudError = (error: string): void => {
        this.log.error(`Cloud says: ${error}`);
    };

    onCloudStop = (): void => {
        void this.getForeignObject(`system.adapter.${this.namespace}`, (err, obj) => {
            if (err) {
                this.log.error(`[onCloudStop]: ${err}`);
            }
            if (obj) {
                obj.common.enabled = false;
                this.timeouts.onCloudStop = setTimeout(() => {
                    this.timeouts.onCloudStop = null;
                    this.setForeignObject(obj._id, obj, err => {
                        if (err) {
                            this.log.error(`[setForeignObject]: ${err}`);
                        }
                        this.terminate();
                    });
                }, 5000);
            } else {
                this.terminate();
            }
        });
    };

    // this is a bug of socket.io
    // sometimes auto-reconnect does not work.
    startConnect(immediately?: boolean): void {
        if (this.waiting) {
            return;
        }

        if (this.connectTimer) {
            clearInterval(this.connectTimer);
            this.connectTimer = null;
        }
        this.connectTimer = setInterval(() => this.connect(), isProUrl(this.config.cloudUrl) ? 30000 : 60000); // on pro there are not so many users as on net.
        if (immediately) {
            void this.connect();
        }
    }

    initConnect(): void {
        this.ioSocket = new SocketCloud(
            this.socket as any as SocketClient,
            {
                apikey: this.apikey,
                uuid: this.uuid!,
                version: this.version!,
                defaultUser: this.socketUser,
            },
            this,
            this.lovelaceServer,
            this.jarvisServer,
        );

        this.ioSocket.on('connect', this.onConnect);
        this.ioSocket.on('disconnect', this.onDisconnect);
        this.ioSocket.on('cloudError', this.onCloudError);
        this.ioSocket.on('cloudConnect', this.onCloudConnect);
        this.ioSocket.on('cloudDisconnect', this.onCloudDisconnect);
        this.ioSocket.on('connectWait', this.onCloudWait);
        this.ioSocket.on('cloudRedirect', this.onCloudRedirect);
        this.ioSocket.on('cloudStop', this.onCloudStop);
    }

    answerWithReason(
        instance: string | false,
        name: 'lovelace' | 'web' | 'admin',
        cb?: (error: null | string, status: number, headers: Record<string, string>, body: string) => void,
    ): void {
        if (!instance) {
            this.log.error(`${name} instance not defined. Please specify the lovelace instance in settings`);
        } else {
            void this.getForeignObjectAsync(instance)
                .catch(() => null)
                .then(obj => {
                    const conn = this.getConnectionString(obj as ioBroker.InstanceObject | null | undefined, name);
                    if (conn) {
                        if (!obj?.common.enabled) {
                            this.log.error(`${name} instance "${instance}" not activated.`);
                        } else {
                            this.log.error(`${name} instance "${instance}" not available.`);
                        }
                    }
                });
        }
        if (cb) {
            cb(`${name} is inactive`, 404, {}, `${name} is inactive`);
        }
    }

    /**
     * The states a visu app reports into when it stores its values in `vis.<X>` rather than through
     * this adapter: `vis.<X>.<device>.<field>`.
     *
     * These six fields are all an app has to report, so they are all that can be created here - and
     * they are created from the definitions below, not from anything the request carries. A client
     * writing a value has no business deciding what an object in the tree looks like.
     */
    private static readonly VIS_STATE =
        /^vis\.\d+\.([^.]+)\.(battery\.level|battery\.state|brightness|currentLocation|alive|instanceId|onScreen)$/;

    /**
     * The text of a request body, whatever shape it survived the way here in.
     *
     * The cloud reads the payload of a POST and passes it on as it holds it: a `Buffer` over a
     * socket that carries binary, and the `{type: 'Buffer', data: [...]}` of its JSON form over one
     * that does not. Stringifying either of those yields a description of the bytes instead of the
     * bytes themselves, and what a visu app reported is lost behind a friendly 200 - the value
     * never reaches `onStateChange()`, because the object parsed there carries no `deviceName`.
     *
     * An object that really is an object keeps being stringified: a caller sending JSON as an
     * object means the JSON, not a description of it.
     */
    private static requestBodyToText(body: unknown): string {
        if (typeof body === 'string') {
            return body;
        }
        if (body === undefined || body === null) {
            return '';
        }
        if (Buffer.isBuffer(body)) {
            return body.toString('utf8');
        }
        if (ArrayBuffer.isView(body)) {
            return Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8');
        }
        if (body instanceof ArrayBuffer) {
            return Buffer.from(body).toString('utf8');
        }
        const serializedBuffer = body as { type?: unknown; data?: unknown };
        if (serializedBuffer.type === 'Buffer' && Array.isArray(serializedBuffer.data)) {
            return Buffer.from(serializedBuffer.data as number[]).toString('utf8');
        }
        return JSON.stringify(body);
    }

    /**
     * The definition of one state a visu app reports into, or null when the id is not one of them.
     *
     * The same six definitions the web adapter holds: an app reaches the installation through
     * either of the two, and what it finds in the tree afterwards must not depend on which of the
     * two ways its value took.
     *
     * @param id the full state id, e.g. `vis.0.tablet.battery.level`
     */
    private static visStateCommon(id: string): ioBroker.StateCommon | null {
        const match = CloudAdapter.VIS_STATE.exec(id);
        if (!match) {
            return null;
        }
        const device = match[1];

        switch (match[2]) {
            case 'battery.level':
                return {
                    name: `Battery status for (${device})`,
                    type: 'number',
                    role: 'battery',
                    unit: '%',
                    min: 0,
                    max: 100,
                    read: true,
                    write: false,
                };

            case 'battery.state':
                return {
                    name: `Battery state for (${device})`,
                    type: 'number',
                    role: 'state',
                    states: { 0: 'unknown', 1: 'unplugged', 2: 'charging', 3: 'full' },
                    read: true,
                    write: false,
                };

            // The one field that is also written from the other side: ioBroker sets the brightness
            // of the display, the app follows it
            case 'brightness':
                return {
                    name: `Brightness of (${device})`,
                    type: 'number',
                    role: 'level',
                    unit: '%',
                    min: 0,
                    max: 100,
                    read: true,
                    write: true,
                };

            case 'currentLocation':
                return {
                    name: `Location of (${device})`,
                    type: 'string',
                    role: 'json',
                    read: true,
                    write: false,
                };

            case 'alive':
                return {
                    name: ALIVE_NAME,
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false,
                };

            case 'onScreen':
                return {
                    name: ON_SCREEN_NAME,
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                };

            case 'instanceId':
                return {
                    name: 'Configured Instance ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                };

            default:
                return null;
        }
    }

    /**
     * Creates the state a visu app reports into, together with the device it belongs to, so the
     * values show up as one device with an online indicator rather than as loose ids.
     *
     * The objects live in `vis.<X>`, a namespace of its own, which is why they are written as
     * foreign objects - unlike the `devices.*` tree this adapter keeps for itself.
     *
     * @param stateId the state to create, already known to be one of [VIS_STATE]
     * @param common its definition
     */
    private async createVisState(stateId: string, common: ioBroker.StateCommon): Promise<void> {
        const deviceId = stateId.split('.').slice(0, 3).join('.');
        if (!this.checkedNames.has(deviceId)) {
            if (!(await this.getForeignObjectAsync(deviceId))) {
                await this.setForeignObjectAsync(deviceId, {
                    type: 'device',
                    common: {
                        name: deviceId.split('.')[2],
                        statusStates: { onlineId: `${deviceId}.alive` },
                    },
                    native: {},
                });
            }
            this.checkedNames.add(deviceId);
        }

        await this.setForeignObjectAsync(stateId, { type: 'state', common, native: {} });
        this.log.debug(`Created "${stateId}" for a visu app`);
    }

    /**
     * Process `/state/<id>` requests from the cloud. Identical to the `/state/:stateId` routes of the web adapter:
     * GET reads the state value (`?json` returns the whole state object), POST writes the state.
     * Body for POST is either `{"val": ..., "ack": ...}` or the value itself
     */
    private async processStateRequest(
        url: string,
        options: {
            method: 'GET' | 'PATCH' | 'POST' | 'DELETE' | 'PUT';
            body?: string | Record<string, any>;
        },
        cb: (error: null | string, status: number, headers: Record<string, string>, body: string) => void,
    ): Promise<void> {
        const method = (options?.method || 'GET').toUpperCase();
        const [pathname, query] = url.split('?');
        let stateName = '';

        const send404 = (): void => {
            const text = `File ${stateName} not found`;
            cb(text, 404, { 'Content-Type': 'text/plain' }, text);
        };

        try {
            stateName = decodeURIComponent(pathname.substring('/state/'.length));
            if (method === 'GET' && stateName) {
                const obj = await this.getForeignObjectAsync(stateName);
                if (!obj) {
                    send404();
                } else {
                    const state = await this.getForeignStateAsync(stateName);
                    if (state !== null && state !== undefined) {
                        const headers = { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' };
                        if (new URLSearchParams(query || '').has('json')) {
                            cb(null, 200, headers, JSON.stringify(state));
                        } else {
                            cb(
                                null,
                                200,
                                headers,
                                state.val === undefined
                                    ? 'undefined'
                                    : state.val === null
                                      ? 'null'
                                      : typeof state.val === 'object'
                                        ? JSON.stringify(state.val)
                                        : state.val.toString(),
                            );
                        }
                    } else {
                        send404();
                    }
                }
            } else if (method === 'POST' && stateName) {
                if (!stateName.trim()) {
                    cb('NO state found', 422, { 'Content-Type': 'text/html' }, `NO state found`);
                    return;
                }
                // Read post
                const body = CloudAdapter.requestBodyToText(options.body);

                // One of the seven states a visu app reports into. Talking to the installation
                // directly the app meets the web adapter, which creates them; through the cloud the
                // request ends here instead, so the same definitions have to exist on this side as
                // well - otherwise a device can never report anything but the values of states that
                // happen to exist already.
                const visCommon = CloudAdapter.visStateCommon(stateName);

                // The command state is the other half of the same report: the app posts
                // `{value, deviceName, name}` into it and `onStateChange()` turns that into
                // `devices.*`. An empty body becomes an empty value there, which is dropped
                // without a word - so it is refused here just like a vis state.
                const isAppReport = !!visCommon || stateName.endsWith('.remote.command');

                if (isAppReport && !body) {
                    // A reported value always carries its value in the body, so an empty one means
                    // the payload was lost on the way - a cloud that forwards a POST without
                    // reading it does exactly that. Writing it anyway would put `NaN` into a
                    // battery level and `false` into `alive`, which is worse than not writing at
                    // all: the state would look like an answer while it is the loss itself.
                    const text = `Empty body for "${stateName}": the value of the app did not arrive`;
                    this.log.warn(text);
                    cb(text, 400, { 'Content-Type': 'text/plain' }, text);
                    return;
                }

                let obj = await this.getForeignObjectAsync(stateName);

                if (!obj && visCommon) {
                    try {
                        await this.createVisState(stateName, visCommon);
                        obj = await this.getForeignObjectAsync(stateName);
                    } catch (e) {
                        this.log.warn(`Cannot create state "${stateName}": ${e}`);
                    }
                }

                if (!obj) {
                    send404();
                } else {
                    // A tree that already exists keeps the name it was created with, and `alive`
                    // was created under one that promised more than it delivers. It is corrected
                    // here - but only while it is still the text this adapter wrote.
                    // The type is corrected as well: one created from a first value of `"true"`
                    // would store every later value as text.
                    if (visCommon && obj.common) {
                        let changed = false;
                        if (obj.common.name === OUTDATED_ALIVE_NAME) {
                            obj.common.name = visCommon.name;
                            changed = true;
                        }
                        if (obj.common.type !== visCommon.type) {
                            obj.common.type = visCommon.type;
                            changed = true;
                        }
                        if (changed) {
                            await this.setForeignObjectAsync(stateName, obj);
                        }
                    }

                    let data: ioBroker.SettableState;
                    try {
                        const maybeObject = JSON.parse(body);
                        if (maybeObject.val !== undefined) {
                            // `create` carried the definition of the state to make while the visu
                            // app in the field was built; the states it may create are known here
                            // now. It is no part of a state, and a state carrying it is refused by
                            // the controller, so it is dropped.
                            const { create: _ignored, ...state } = maybeObject;
                            data = state;
                        } else {
                            data = { val: body };
                        }
                    } catch {
                        // not an object
                        data = { val: body };
                    }
                    if (obj.common.type === 'number') {
                        data.val = parseFloat(data.val as string);
                    } else if (obj.common.type === 'boolean') {
                        data.val =
                            data.val === true ||
                            data.val === 'true' ||
                            data.val === 1 ||
                            data.val === '1' ||
                            data.val === 'ON' ||
                            data.val === 'on' ||
                            data.val === 'AN' ||
                            data.val === 'an';
                    }
                    if (visCommon) {
                        // What an app reports is a report, not an order: it is written as
                        // acknowledged whatever the request says, so the value does not sit in the
                        // state as a command that still waits to be carried out.
                        data.ack = true;
                    }

                    await this.setForeignStateAsync(stateName, data);
                    cb(null, 200, { 'Content-Type': 'application/json' }, JSON.stringify({ id: stateName }));
                }
            } else {
                // No such route in web adapter
                stateName = pathname;
                send404();
            }
        } catch (e) {
            cb(`500. Error: ${e}`, 500, { 'Content-Type': 'text/html' }, `500. Error: ${e}`);
        }
    }

    private patchIndexHtml(page: Buffer | string): Buffer {
        page = typeof page === 'string' ? page : page.toString('utf-8');
        const lines = page.split('\n');
        // extract list of tabs
        const beforeList = [];
        let list = [];
        const afterList = [];
        let listFound: false | true | 'after' = false;
        // Find 'list = [' and remember everything before it
        for (let i = 0; i < lines.length; i++) {
            if (!listFound) {
                if (lines[i].startsWith('list = [')) {
                    listFound = true;
                    list.push(lines[i]);
                } else {
                    beforeList.push(lines[i]);
                }
            } else if (listFound === true) {
                // Find after list '];' and remember everything after it
                if (lines[i].includes('];')) {
                    listFound = 'after';
                    list.push(lines[i]);
                } else {
                    list.push(lines[i]);
                }
            } else if (listFound === 'after') {
                afterList.push(lines[i]);
            }
        }
        // Modify the list
        // parse list
        try {
            const listData: {
                name: string;
                img: string;
                link: string;
                localLink: string;
                color: string;
                pro?: boolean;
                id: string;
                instance: number;
            }[] = JSON.parse(
                list
                    .join('\n')
                    .trim()
                    .replace(/list = /, '')
                    .replace(/;$/, ''),
            );
            // Remove all double entries
            const uniqueList: {
                name: string;
                img: string;
                link: string;
                localLink: string;
                color: string;
                pro?: boolean;
                id: string;
                instance: number;
            }[] = [];

            for (const item of listData) {
                if (!uniqueList.find(el => el.link === item.link)) {
                    if (
                        this.config.onlyViewer &&
                        (item.link === 'admin/index.html' || item.link.includes('edit.html'))
                    ) {
                        continue;
                    }
                    uniqueList.push(item);
                }
            }
            list = `list = ${JSON.stringify(uniqueList, null, 2)};`.split('\n');
        } catch (e) {
            this.log.error(`Cannot parse list from index.html: ${e}`);
            return Buffer.from(page);
        }

        // Combine everything together
        return Buffer.from(
            `${beforeList.join('\n')}
${list.join('\n')}
${afterList.join('\n')}`,
        );
    }

    async connect(): Promise<void> {
        if (this.waiting) {
            return;
        }
        if (this.config.allowAdmin) {
            const obj = await this.getForeignObjectAsync(this.config.allowAdmin).catch(() => null);
            this.instanceUsers.admin = CloudAdapter.getInstanceUser(obj);
            if (obj) {
                this.adminServer = this.getConnectionString(obj as ioBroker.InstanceObject | null | undefined, 'admin');
            }
        }
        if (this.config.lovelace) {
            const obj = await this.getForeignObjectAsync(this.config.lovelace).catch(() => null);
            this.instanceUsers.lovelace = CloudAdapter.getInstanceUser(obj);
            if (obj) {
                this.lovelaceServer = this.getConnectionString(
                    obj as ioBroker.InstanceObject | null | undefined,
                    'lovelace',
                );
            }
        }
        if (this.config.jarvis) {
            const obj = await this.getForeignObjectAsync(this.config.jarvis).catch(() => null);
            this.jarvisServer = this.getJarvisConnection(obj as ioBroker.InstanceObject | null | undefined);
        }
        if (this.config.instance) {
            const obj = await this.getForeignObjectAsync(this.config.instance).catch(() => null);
            this.instanceUsers.web = CloudAdapter.getInstanceUser(obj);
            if (obj) {
                this.webSupportsConfig = obj.common.version.split('.')[0] >= '7';
                this.server = this.getConnectionString(obj as ioBroker.InstanceObject | null | undefined, 'web');
            }
        }

        this.log.debug(`Connection attempt to ${this.config.cloudUrl} ...`);

        if (this.socket) {
            this.socket.disconnect();
            this.socket.off();
        }

        this.socket = createCloudSocket(this.config.cloudUrl, {
            reconnection: !this.config.restartOnDisconnect,
            rejectUnauthorized: !this.config.allowSelfSignedCertificate,
            timeout: parseInt(this.config.connectionTimeout as any as string, 10) || 10000,
        });

        if (this.server || this.lovelaceServer || this.adminServer || this.jarvisServer) {
            this.initConnect();
        }

        this.socket.on('connect_error', (error: string): void => {
            this.log.error(`Error while connecting to cloud: ${error}`);
        });

        // cannot use "pong" because reserved by socket.io
        this.socket.on('pongg', (/*error*/) => {
            this.sentAtAnsweredPing = this.sentAtPing;
            if (this.timeouts.detectDisconnect) {
                clearTimeout(this.timeouts.detectDisconnect);
                this.timeouts.detectDisconnect = null;
            }
        });

        this.socket.on(
            'method',
            (
                url: string,
                options: {
                    method: 'GET' | 'PATCH' | 'POST' | 'DELETE' | 'PUT';
                    body?: string | Record<string, any>;
                },
                cb: (error: null | string, status: number, headers: Record<string, string>, body: string) => void,
            ): void => {
                if (url.startsWith('/lovelace/')) {
                    url = url.replace(/^\/lovelace\//, '/');
                    if (!this.lovelaceServer) {
                        this.answerWithReason(this.config.lovelace, 'lovelace', cb);
                    } else {
                        axios({
                            url: this.lovelaceServer + url,
                            method: options.method,
                            data: options.body,
                            // responseType: 'arraybuffer',
                            validateStatus: status => status < 400,
                        })
                            .then(response =>
                                cb(
                                    null,
                                    response.status,
                                    response.headers as Record<string, string>,
                                    JSON.stringify(response.data),
                                ),
                            )
                            .catch(error => {
                                if (error.response) {
                                    this.log.error(
                                        `Cannot request lovelace pages "${url}": ${error.response.data || error.response.status}`,
                                    );
                                    cb(
                                        error.response.data || error.response.status,
                                        error.response.status || 501,
                                        error.response.headers,
                                        JSON.stringify(error.response.data),
                                    );
                                } else {
                                    this.log.error(`Cannot request lovelace pages "${url}": ${error.code}`);
                                    cb(error.code, 501, {}, JSON.stringify({ error: 'unexpected error' }));
                                }
                            });
                    }
                } else if (url.startsWith('/state/')) {
                    void this.processStateRequest(url, options, cb);
                } else {
                    if (!this.server) {
                        this.log.error(`Unexpected request: ${url}`);
                        this.answerWithReason(this.config.instance, 'web', cb);
                    } else {
                        axios({
                            url: this.server + url,
                            method: options.method,
                            data: options.body,
                            // responseType: 'arraybuffer',
                            validateStatus: status => status < 400,
                        })
                            .then(response =>
                                cb(
                                    null,
                                    response.status,
                                    response.headers as Record<string, string>,
                                    JSON.stringify(response.data),
                                ),
                            )
                            .catch(error => {
                                if (error.response) {
                                    this.log.error(
                                        `Cannot request web pages "${this.server}${url}": ${error.response.data || error.response.status}`,
                                    );
                                    cb(
                                        error.response.data || error.response.status,
                                        error.response.status || 501,
                                        error.response.headers,
                                        JSON.stringify(error.response.data),
                                    );
                                } else {
                                    this.log.error(`Cannot request web pages "${this.server}${url}": ${error.code}`);
                                    cb(error.code, 501, {}, JSON.stringify({ error: 'unexpected error' }));
                                }
                            });
                    }
                }
            },
        );

        this.socket.on(
            'html',
            (
                url: string,
                cb: (error: null | string, status: number, headers: Record<string, string>, body: string) => void,
            ) => {
                try {
                    if (url.match(/^\/admin\//)) {
                        if (this.adminServer && this.config.allowAdmin) {
                            url = url.substring(6);
                            if (url.includes('loginBackgroundImage')) {
                                console.log('AAA');
                            }
                            if (url === '/@@loginBackgroundImage@@') {
                                url = '/files/admin.0/login-bg.png';
                            }

                            axios
                                .get(this.adminServer + url, {
                                    responseType: 'arraybuffer',
                                    validateStatus: status => status < 400,
                                    maxRedirects: 0,
                                })
                                .then(response =>
                                    cb(
                                        null,
                                        response.status,
                                        response.headers as Record<string, string>,
                                        response.data,
                                    ),
                                )
                                .catch(error => {
                                    if (error.response) {
                                        this.log.error(
                                            `Cannot request admin pages: ${error.response.data || error.response.status}`,
                                        );
                                        cb(
                                            error.code,
                                            error.response.status || 501,
                                            error.response.headers,
                                            error.response.data,
                                        );
                                    } else {
                                        this.log.error('Cannot request admin pages: no response');
                                        cb('no response', 501, {}, 'no response from admin');
                                    }
                                });
                        } else {
                            this.answerWithReason(this.config.allowAdmin, 'admin');

                            cb(
                                'Enable admin in cloud settings. And only pro.',
                                404,
                                {},
                                'Enable admin in cloud settings. And only pro.',
                            );
                        }
                    } else if (
                        url.startsWith('/adapter/') ||
                        // legacy (materialize) adapter settings load these files from admin via ../../js/ and ../../css/
                        url.startsWith('/js/') ||
                        url.startsWith('/css/') ||
                        // Material Icons font, referenced by admin's css/adapter.css as ../lib/fonts/material.woff2
                        url.startsWith('/lib/fonts/') ||
                        // web adapter has an older materialize.css without the Material Icons font-face
                        url.startsWith('/lib/css/materialize.css') ||
                        url.startsWith('/lib/js/jquery.ui.touch-punch') ||
                        url.startsWith('/lib/js/ace-') ||
                        url.startsWith('/lib/js/cron') ||
                        url.startsWith('/lib/js/jqGrid')
                    ) {
                        // if admin
                        if (this.adminServer && this.config.allowAdmin) {
                            axios
                                .get(this.adminServer + url, {
                                    responseType: 'arraybuffer',
                                    validateStatus: status => status < 400,
                                    maxRedirects: 0,
                                })
                                .then(response =>
                                    cb(
                                        null,
                                        response.status,
                                        response.headers as Record<string, string>,
                                        response.data,
                                    ),
                                )
                                .catch(error => {
                                    if (error.response) {
                                        this.log.error(
                                            `Cannot request admin pages: ${error.response.data || error.response.status}`,
                                        );
                                        cb(
                                            error.code,
                                            error.response.status || 501,
                                            error.response.headers,
                                            error.response.data,
                                        );
                                    } else {
                                        this.log.error('Cannot request admin pages: no response');
                                        cb('no response', 501, {}, 'no response from admin');
                                    }
                                });
                        } else {
                            this.answerWithReason(this.config.allowAdmin, 'admin');

                            cb(
                                'Enable admin in cloud settings. And only pro.',
                                404,
                                {},
                                'Enable admin in cloud settings. And only pro.',
                            );
                        }
                    } else if (url.startsWith('/lovelace/')) {
                        // if lovelace
                        if (this.lovelaceServer && this.config.lovelace) {
                            url = url.replace(/^\/lovelace\//, '/');
                            axios
                                .get(this.lovelaceServer + url, {
                                    responseType: 'arraybuffer',
                                    validateStatus: status => status < 400,
                                    maxRedirects: 0,
                                })
                                .then(response =>
                                    cb(
                                        null,
                                        response.status,
                                        response.headers as Record<string, string>,
                                        response.data,
                                    ),
                                )
                                .catch(error => {
                                    if (error.response) {
                                        this.log.error(
                                            `Cannot request lovelace pages "${this.lovelaceServer + url}": ${error.response.data || error.response.status}`,
                                        );
                                        cb(
                                            error.code,
                                            error.response.status || 501,
                                            error.response.headers,
                                            error.response.data,
                                        );
                                    } else {
                                        this.log.error(
                                            `Cannot request lovelace pages "${this.lovelaceServer + url}": no response`,
                                        );
                                        cb('no response', 501, {}, 'no response from lovelace');
                                    }
                                });
                        } else {
                            this.answerWithReason(this.config.lovelace, 'lovelace', cb);
                        }
                    } else if (this.server) {
                        // cloud wants to know the list of possible instances
                        /* Remove comments after the new cloud is online
                        if (url === '/' && this.webSupportsConfig) {
                            // this is possible only with a new Cloud. Activate it later
                            axios
                                .get(`${this.server}/config.json`, {
                                    responseType: 'arraybuffer',
                                    validateStatus: status => status < 400,
                                })
                                .then(response =>
                                    cb(
                                        null,
                                        response.status,
                                        response.headers as Record<string, string>,
                                        response.data,
                                    ),
                                )
                                .catch(error => {
                                    if (error.response) {
                                        this.log.error(
                                            `Cannot request web pages "${this.server + url}": ${error.response.data || error.response.status}`,
                                        );
                                        cb(
                                            error.code,
                                            error.response.status || 501,
                                            error.response.headers,
                                            error.response.data,
                                        );
                                    } else {
                                        this.log.error(`Cannot request web pages"${this.server + url}": no response`);
                                        cb('no response', 501, {}, 'no response from web');
                                    }
                                });
                            return;
                        }
                        */
                        // web
                        axios
                            .get(this.server + url, {
                                responseType: 'arraybuffer',
                                validateStatus: status => status < 400,
                                maxRedirects: 0,
                            })
                            .then(response => {
                                // if url === '/'  or url === '/index.html' modify the answer
                                if (url === '/' || url === '/index.html') {
                                    response.data = this.patchIndexHtml(response.data);
                                }

                                cb(null, response.status, response.headers as Record<string, string>, response.data);
                            })
                            .catch(error => {
                                if (error.response) {
                                    this.log.error(
                                        `Cannot request web pages "${this.server + url}": ${error.response.data || error.response.status}`,
                                    );
                                    cb(
                                        error.code,
                                        error.response.status || 501,
                                        error.response.headers,
                                        error.response.data,
                                    );
                                } else {
                                    this.log.error(`Cannot request web pages"${this.server + url}": no response`);
                                    cb('no response', 501, {}, 'no response from web');
                                }
                            });
                    } else {
                        // analyse answer
                        this.answerWithReason(this.config.instance, 'web', cb);
                    }
                } catch (e) {
                    this.log.error(`Cannot request: ${e}`);
                    cb('Admin or Web are inactive.', 404, {}, 'Admin or Web are inactive.');
                }
            },
        );

        this.socket.on('ifttt', this.processIfttt);

        this.socket.on('iftttError', (error: string): void =>
            this.log.error(`Error from IFTTT: ${JSON.stringify(error)}`),
        );

        this.socket.on('cloudError', (error: string): void => this.log.error(`Cloud says: ${error}`));

        this.socket.on(
            'service',
            async (
                data: { name?: string; data: any },
                callback?: (result?: {
                    error?: string;
                    result?: string;
                    val?: ioBroker.StateValue;
                    plain?: boolean;
                }) => void,
            ): Promise<void> => {
                this.log.debug(`service: ${JSON.stringify(data)}`);
                // supported services:
                // - text2command
                // - simpleApi
                // - custom, e.g. torque
                if (!data?.name) {
                    if (callback) {
                        callback({ error: 'no name' });
                    }
                } else if (data.name === 'ifttt' && this.config.iftttKey) {
                    await this.processIfttt(data.data);
                    callback?.();
                } else {
                    let isCustom = false;
                    if (data.name.match(/^custom_/)) {
                        data.name = data.name.substring(7);
                        isCustom = true;
                    }

                    if (this.config.allowedServices[0] === '*' || this.config.allowedServices.includes(data.name)) {
                        if (!isCustom && data.name === 'text2command') {
                            if (this.config.text2command !== undefined && (this.config.text2command as string) !== '') {
                                this.setForeignState(
                                    `text2command.${this.config.text2command}.text`,
                                    decodeURIComponent(data.data),
                                    err => {
                                        callback?.({ result: err?.toString() || 'Ok' });
                                    },
                                );
                            } else {
                                this.log.warn('Received service text2command, but instance is not defined');
                                callback?.({ error: 'instance is not defined' });
                            }
                        } else if (!isCustom && (data.name === 'simpleApi' || data.name === 'simpleapi')) {
                            // GET https://iobroker.net/service/simpleApi/<user-app-key>/get/system.this.admin.0.cputime
                            const parts = (data.data || '').split('/');
                            if (parts[0] === 'get') {
                                if (callback) {
                                    try {
                                        const state: (ioBroker.State & { result?: string }) | null | undefined =
                                            await this.getForeignStateAsync(parts[1]);
                                        if (state) {
                                            state.result = 'Ok';
                                            callback(state);
                                        } else {
                                            callback({ result: 'Not found' });
                                        }
                                    } catch (error) {
                                        callback({ error: error.toString() });
                                    }
                                }
                            } else if (parts[0] === 'getPlainValue') {
                                if (callback) {
                                    try {
                                        const state: (ioBroker.State & { result?: string }) | null | undefined =
                                            await this.getForeignStateAsync(parts[1]);
                                        if (state) {
                                            callback({ result: 'Ok', val: state.val, plain: true });
                                        } else {
                                            callback({ result: 'Not found', val: null, plain: true });
                                        }
                                    } catch (error) {
                                        callback({ error: error.toString() });
                                    }
                                }
                            } else if (parts[0] === 'set') {
                                // https://iobroker.pro/service/simpleapi/<user-app-key>/set/stateID?value=1
                                if (callback) {
                                    const result = parts[1].split('?');
                                    const id: string = result[0];
                                    let val: string = result[1];
                                    if (id === undefined || val === undefined) {
                                        callback({ error: 'invalid call' });
                                        return;
                                    }
                                    val = val.replace(/^value=/, '');
                                    try {
                                        const obj = await this.getForeignObjectAsync(id);
                                        if (obj?.type !== 'state') {
                                            callback({ error: 'only states can be controlled' });
                                        } else {
                                            if (obj.common?.type === 'boolean') {
                                                await this.setForeignStateAsync(
                                                    id,
                                                    val === 'true' || val === '1' || val === 'ON' || val === 'on',
                                                );
                                            } else if (obj.common?.type === 'number') {
                                                await this.setForeignStateAsync(id, parseFloat(val));
                                            } else {
                                                await this.setForeignStateAsync(id, val);
                                            }

                                            callback({ result: 'Ok' });
                                        }
                                    } catch (e) {
                                        callback({ error: e.toString() });
                                    }
                                }
                            } else {
                                callback?.({ error: 'not implemented' });
                            }
                        } else if (isCustom) {
                            const obj = await this.getObjectAsync(`services.custom_${data.name}`);
                            if (!obj) {
                                try {
                                    await this.setObjectAsync(`services.custom_${data.name}`, {
                                        _id: `${this.namespace}.services.custom_${data.name}`,
                                        type: 'state',
                                        common: {
                                            name: `Service for ${data.name}`,
                                            write: false,
                                            read: true,
                                            type: 'mixed',
                                            role: 'value',
                                        },
                                        native: {},
                                    });
                                } catch (e) {
                                    callback?.({ result: e.toString() });
                                    return;
                                }
                            }
                            try {
                                await this.setStateAsync(`services.custom_${data.name}`, data.data, false);
                                callback?.({ result: 'Ok' });
                            } catch (e) {
                                callback?.({ result: e.toString() });
                            }
                        } else {
                            callback?.({ error: 'not allowed' });
                        }
                    } else {
                        this.log.warn(`Received service "${data.name}", but it is not found in whitelist`);
                        callback?.({ error: 'blocked' });
                    }
                }
            },
        );

        // Remote shell (SSH jump host): the cloud forwards a direct-tcpip channel, we open the local TCP
        // socket and pipe it. A fresh tunnel manager per connection - a reconnect kills every open tunnel.
        this.sshTunnel?.destroy();
        this.sshTunnel = new CloudSshTunnel({
            emit: (event: string, ...args: any[]): void => {
                this.socket?.emit(event, ...args);
            },
            log: {
                debug: (m: string): void => this.log.debug(m),
                warn: (m: string): void => this.log.warn(m),
                error: (m: string): void => this.log.error(m),
            },
            enabled: !!this.config.sshEnabled && this.apikey.startsWith('@pro_'),
            rules: Array.isArray(this.config.sshRules) ? this.config.sshRules : [],
        });

        this.socket.on('sshOpen', (id: string, host: string, port: number): void =>
            this.sshTunnel?.open(id, host, Number(port)),
        );
        this.socket.on('sshData', (id: string, data: string): void => this.sshTunnel?.write(id, data));
        this.socket.on('sshClose', (id: string): void => this.sshTunnel?.close(id));

        this.socket.on('error', (error: string): void => {
            console.error(`Some error: ${error}`);
            this.startConnect();
        });
    }

    /**
     * Logs why the app-key could not be got and returns how long to wait before the next try: 10 seconds, then twice
     * as long each time, at most 5 minutes. The adapter keeps trying - after a lost connection it has to come back by
     * itself, however long the network or the server is away.
     *
     * @param url the address that did not answer
     * @param error what axios rejected with
     */
    private nextAppKeyRetry(url: string, error: unknown): number {
        const delay = appKeyRetryDelay(this.appKeyAttempts);
        this.appKeyAttempts++;
        this.log.warn(
            `Cannot reach "${url}" (${failureReason(error)}): no connection or server offline. Retry in ${delay / 1000} seconds`,
        );
        return delay;
    }

    _createAppKey(cb: (error: string | null, key?: string) => void): void {
        this.log.info('Create new APP-KEY...');
        const url = `https://${this.config.server}:3001/api/v1/appkeys`;

        axios
            .post(url, null, {
                headers: {
                    Authorization: `Basic ${Buffer.from(`${this.login}:${this.password}`).toString('base64')}`,
                },
                timeout: APP_KEY_TIMEOUT,
                validateStatus: (status: number): boolean => status < 400,
            })
            .then(response => {
                this.appKeyAttempts = 0;
                const body: { key?: string[] } = response.data;

                if (body?.key?.[0]) {
                    this.log.info(`New APP-KEY is ${body.key[0]}`);
                    cb(null, body.key[0]);
                } else {
                    cb(`Cannot create app-key on server "${url}": ${JSON.stringify(body)}`);
                }
            })
            .catch(error => {
                if (isTemporaryError(error)) {
                    this.timeouts.createAppKey = setTimeout(
                        () => {
                            this.timeouts.createAppKey = null;
                            this._createAppKey(cb);
                        },
                        this.nextAppKeyRetry(url, error),
                    );
                } else if (error.response?.status === 401) {
                    return cb(
                        `${LOGIN_REJECTED} (may be it is ${this.config.server === 'iobroker.pro' ? 'iobroker.net' : 'iobroker.pro'})`,
                    );
                } else if (error.response?.data) {
                    const body = error.response.data;

                    if (body?.key?.[0]) {
                        this.log.info(`New APP-KEY is ${body.key[0]}`);
                        cb(null, body.key[0]);
                    } else {
                        cb(
                            `Cannot create app-key on server "${url}": ${
                                error.response?.status ||
                                (error.response?.data && JSON.stringify(error.response.data)) ||
                                'unknown error'
                            }`,
                        );
                    }
                } else {
                    cb(`Cannot create app-key on server "${url}": ${error.code || 'unknown error'}`);
                }
            });
    }

    _readAppKeyFromCloud(
        server: 'iobroker.pro' | 'iobroker.net' | undefined,
        login: string | undefined,
        password: string | undefined,
        cb: (error: string | null, key?: string) => void,
    ): void {
        server ||= this.config.server;
        login ||= this.login;
        password ||= this.password;

        if (!server.length) {
            cb('Servername not provided. Please check your configuration!');
            return;
        }
        if (!login.length) {
            cb('Login not provided. Please check your configuration!');
            return;
        }
        if (!password.length) {
            cb('Password not provided. Please check your configuration!');
            return;
        }

        const url = `https://${server}:3001/api/v1/appkeys`;

        axios
            .get(url, {
                headers: { Authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}` },
                timeout: APP_KEY_TIMEOUT,
                validateStatus: status => status < 400,
            })
            .then(response => {
                this.appKeyAttempts = 0;
                const body = response.data;

                if (body?.[0]?.key) {
                    cb(null, body[0].key);
                } else if (body) {
                    this._createAppKey(cb);
                } else {
                    // todo: create key
                    cb(
                        `Cannot create app-key on server "${url}": ${body ? JSON.stringify(body) : 'key does not exist'}`,
                    );
                }
            })
            .catch(error => {
                if (isTemporaryError(error)) {
                    this.timeouts.readAppKey = setTimeout(
                        () => {
                            this.timeouts.readAppKey = null;
                            this._readAppKeyFromCloud(server, login, password, cb);
                        },
                        this.nextAppKeyRetry(url, error),
                    );
                } else if (error.response && error.response.status === 401) {
                    return cb(
                        `${LOGIN_REJECTED} (may be it is ${this.config.server === 'iobroker.pro' ? 'iobroker.net' : 'iobroker.pro'})`,
                    );
                } else if (error.response && error.response.data) {
                    const body = error.response.data;

                    if (body?.[0]?.key) {
                        this.log.info(`New APP-KEY is ${body[0].key}`);
                        cb(null, body[0].key);
                    } else {
                        cb(
                            `Cannot create app-key on server "${url}": ${
                                (error.response && error.response.status) ||
                                (error.response && error.response.data && JSON.stringify(error.response.data)) ||
                                'unknown error'
                            }`,
                        );
                    }
                } else {
                    cb(`Cannot create app-key on server "${url}": ${error.code || 'unknown error'}`);
                }
            });
    }

    readAppKeyFromCloud(): Promise<string> {
        return new Promise<string>((resolve, reject) =>
            this._readAppKeyFromCloud(undefined, undefined, undefined, (err, key) =>
                err ? reject(new Error(err)) : resolve(key!),
            ),
        );
    }

    async main(): Promise<void> {
        this.config.pingTimeout = parseInt(this.config.pingTimeout as any as string, 10) || 5000;
        if (this.config.pingTimeout < 3000) {
            this.config.pingTimeout = 3000;
        }

        if (this.config.deviceOffLevel === undefined) {
            this.config.deviceOffLevel = 30;
        }

        const credentials = await this.resolveCredentials({
            credentialType: this.config.credentialType,
            credentialId: this.config.credentialId,
            login: this.config.login,
            pass: this.config.pass,
        });
        this.login = credentials?.login || '';
        this.password = credentials?.password || '';

        if (this.config.credentialType === 'manager' && this.config.credentialId && Credentials?.subscribeCredentials) {
            try {
                this.unsubscribeCredentials =
                    await Credentials.subscribeCredentials<Credentials.LoginPasswordCredentials>(
                        this,
                        this.config.credentialId,
                        (_id, changedCredentials) => {
                            if (
                                !changedCredentials ||
                                changedCredentials.values.login !== this.login ||
                                changedCredentials.values.password !== this.password
                            ) {
                                this.log.info('Credentials changed. Restarting adapter...');
                                this.restart();
                            }
                        },
                    );
            } catch (error) {
                this.log.error(
                    `Cannot subscribe to credentials "${this.config.credentialId}": ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }

        // Fix command object
        const commandObj = await this.getObjectAsync('remote.command');
        if (commandObj?.common && !commandObj.common.write) {
            commandObj.common.write = true;
            await this.setForeignObject(commandObj._id, commandObj);
        }

        this.config.deviceOffLevel = parseFloat(this.config.deviceOffLevel as any as string) || 0;
        this.config.concatWord = (this.config.concatWord || '').toString().trim();
        this.config.apikey = (this.config.apikey || '').trim();
        this.config.replaces = Array.isArray(this.config.replaces)
            ? this.config.replaces
            : this.config.replaces?.split(',') || null;
        this.config.cloudUrl = (this.config.cloudUrl || '').toString();

        this.config.server ||= 'iobroker.pro';

        if (this.login !== (this.login || '').trim().toLowerCase()) {
            this.log.error('Please write your login only in lowercase!');
        }

        if (this.login && this.password && this.config.useCredentials) {
            if (this.config.server === 'iobroker.pro') {
                this.config.cloudUrl = this.config.cloudUrl.replace('iobroker.net', 'iobroker.pro');
            } else if (this.config.server === 'iobroker.net') {
                this.config.cloudUrl = this.config.cloudUrl.replace('iobroker.pro', 'iobroker.net');
            }

            // no network or the server down: readAppKeyFromCloud tries again until it gets an answer
            try {
                this.apikey = await this.readAppKeyFromCloud();
            } catch (error) {
                // an answer that waiting does not change (wrong login): the settings have to be fixed
                const message = error instanceof Error ? error.message : String(error);
                this.loginRejected = message.startsWith(LOGIN_REJECTED);
                this.log.error(`${message}. Not connecting to the cloud`);
                return;
            }
        } else {
            this.apikey = this.config.apikey;
        }

        if (this.apikey?.startsWith('@pro_')) {
            if (!isProUrl(this.config.cloudUrl)) {
                this.config.cloudUrl = DEFAULT_URL_PRO;
            }
        } else {
            this.config.allowAdmin = false;
            this.config.lovelace = false;
            this.config.jarvis = false;
        }

        if (this.config.replaces) {
            const text = [];
            for (let r = 0; r < this.config.replaces.length; r++) {
                text.push(`"${this.config.replaces.join(', ')}"`);
            }
            this.log.debug(`Following strings will be replaced in names: ${text.join(', ')}`);
        }

        // process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

        if (typeof this.config.allowedServices === 'string') {
            this.config.allowedServices = (this.config.allowedServices || '').split(/[,\s]+/);
        } else if (!Array.isArray(this.config.allowedServices)) {
            this.config.allowedServices = [];
        }
        this.config.allowedServices = this.config.allowedServices.map(s => s.trim());

        await this.setStateAsync('info.connection', false, true);
        // Signal whether an SSH server is reachable here, so the admin GUI can guide the remote-shell setup.
        void this.checkSshAvailability();
        this.config.cloudUrl = this.config.cloudUrl || DEFAULT_URL_NET;

        if (!this.apikey) {
            return this.log.error('No api-key found. Please get one on https://iobroker.net');
        }

        if (this.config.iftttKey) {
            await this.subscribeStatesAsync('services.ifttt');
            // create ifttt object
            try {
                const obj = await this.getObjectAsync('services.ifttt');
                if (!obj) {
                    await this.setObjectAsync('services.ifttt', {
                        _id: `${this.namespace}.services.ifttt`,
                        type: 'state',
                        common: {
                            name: 'IFTTT value',
                            write: true,
                            role: 'state',
                            read: true,
                            type: 'mixed',
                            desc: 'All written data will be sent to IFTTT. If no state specified all requests from IFTTT will be saved here',
                        },
                        native: {},
                    });
                }
            } catch (e) {
                this.log.error(e);
            }
        }

        if (this.config.instance && !this.config.instance.startsWith('system.adapter.')) {
            this.config.instance = `system.adapter.${this.config.instance}`;
        }
        if (this.config.allowAdmin && !this.config.allowAdmin.startsWith('system.adapter.')) {
            this.config.allowAdmin = `system.adapter.${this.config.allowAdmin}`;
        }
        if (this.config.lovelace && !this.config.lovelace.startsWith('system.adapter.')) {
            this.config.lovelace = `system.adapter.${this.config.lovelace}`;
        }
        if (this.config.jarvis && !this.config.jarvis.startsWith('system.adapter.')) {
            this.config.jarvis = `system.adapter.${this.config.jarvis}`;
        }

        this.subscribeStates('smart.*');
        this.subscribeStates('remote.command');
        if (this.config.instance) {
            try {
                await this.subscribeForeignObjectsAsync(this.config.instance);
            } catch (err) {
                this.log.error(`Cannot subscribe: ${err}`);
            }
        }
        if (this.config.allowAdmin) {
            try {
                await this.subscribeForeignObjectsAsync(this.config.allowAdmin);
            } catch (err) {
                this.log.error(`Cannot subscribe: ${err}`);
            }
        }
        if (this.config.lovelace) {
            try {
                await this.subscribeForeignObjectsAsync(this.config.lovelace);
            } catch (err) {
                this.log.error(`Cannot subscribe: ${err}`);
            }
        }
        if (this.config.jarvis) {
            try {
                await this.subscribeForeignObjectsAsync(this.config.jarvis);
            } catch (err) {
                this.log.error(`Cannot subscribe: ${err}`);
            }
        }

        this.log.info(`Connecting with ${this.config.cloudUrl} with "${this.apikey}"`);

        const uuidObj = await this.getForeignObjectAsync('system.meta.uuid');
        if (uuidObj?.native) {
            this.uuid = uuidObj.native.uuid;
        }
        if (!this.uuid) {
            throw new Error('No UUID found');
        }

        this.connecting = true;
        this.startConnect(true);
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new CloudAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new CloudAdapter())();
}
