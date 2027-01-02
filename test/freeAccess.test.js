'use strict';
/**
 * Unit tests for the notice about the end of the free remote access via iobroker.net.
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { FREE_ACCESS_ANNOUNCEMENT, FREE_ACCESS_END, freeAccessEndsSoon } = require('../build/lib/freeAccess');
const { DEFAULT_URL_NET, DEFAULT_URL_PRO } = require('../build/lib/cloudSocket');

const BEFORE = Date.parse('2027-02-28T22:59:59Z');

describe('End of the free remote access via iobroker.net', () => {
    it('is told until the end of 28 February 2027 in Germany, then the server tells it', () => {
        assert.equal(freeAccessEndsSoon(DEFAULT_URL_NET, BEFORE), true);
        assert.equal(freeAccessEndsSoon(DEFAULT_URL_NET, FREE_ACCESS_END), false);
        assert.equal(FREE_ACCESS_END - BEFORE, 1000);
    });

    it('is told for iobroker.net only, however its address is written', () => {
        for (const url of ['https://iobroker.net:10555', 'wss://iobroker.net/adapter', 'IoBroker.net', ' https://www.iobroker.net ']) {
            assert.equal(freeAccessEndsSoon(url, BEFORE), true, url);
        }
        for (const url of [DEFAULT_URL_PRO, 'https://cloud.example.com', 'https://my-iobroker.net:10555', 'https://iobroker.network', 'https://iobroker.net.example.com', '', undefined]) {
            assert.equal(freeAccessEndsSoon(url, BEFORE), false, url);
        }
    });

    it('is shown in the settings for an account of iobroker.net only', () => {
        const { items } = JSON.parse(readFileSync(join(__dirname, '../admin/jsonConfig.json'), 'utf8')).items._options;
        assert.equal(items._freeAccessLink.href, FREE_ACCESS_ANNOUNCEMENT);
        for (const item of [items._freeAccessEnds, items._freeAccessLink]) {
            const hidden = new Function('data', `return ${item.hidden}`);
            assert.equal(!!hidden({ useCredentials: true, server: 'iobroker.net', apikey: '' }), false);
            assert.equal(!!hidden({ useCredentials: true, server: 'iobroker.pro', apikey: 'old key of net' }), true);
            assert.equal(!!hidden({ useCredentials: false, server: 'iobroker.pro', apikey: 'key of net' }), false);
            assert.equal(!!hidden({ useCredentials: false, server: 'iobroker.net', apikey: '@pro_user_1' }), true);
            assert.equal(!!hidden({ useCredentials: false, server: 'iobroker.net', apikey: '' }), true);
        }
    });
});
