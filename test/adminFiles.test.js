'use strict';
/**
 * Which files the cloud gets from admin and which from web.
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const { isAdminFile } = require('../build/lib/adminFiles');

describe('Files that only admin has', () => {
    it('takes what legacy settings load from admin', () => {
        for (const url of [
            '/adapter/hm-rpc/index_m.html',
            '/js/adapter-settings.js',
            '/css/adapter.css',
            '/lib/fonts/material.woff2',
            '/lib/css/materialize.css',
            '/lib/js/crypto-js/crypto-js.js',
            '/lib/js/ace-1.2.0/ace.js',
        ]) {
            assert.equal(isAdminFile(url, true), true, url);
        }
    });

    it('leaves the rest to web', () => {
        for (const url of ['/', '/vis-2/js/main.js', '/lib/js/socket.io.js', '/lib/js/jquery-1.11.2.min.js']) {
            assert.equal(isAdminFile(url, true), false, url);
        }
    });

    it('takes the files of adapters from web if there is no admin', () => {
        assert.equal(isAdminFile('/adapter/ping/webcomponents/ping-device.json', false), false);
        assert.equal(isAdminFile('/js/adapter-settings.js', false), true);
    });
});
