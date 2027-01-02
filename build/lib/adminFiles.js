"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isAdminFile = isAdminFile;
/**
 * The files that only admin has, but that are requested without `/admin/` before them.
 *
 * Legacy (materialize) settings of adapters load them relative to their page, as `../../js/`, `../../css/` and
 * `../../lib/`. The web adapter has a `lib` directory too, so only what it does not have goes to admin.
 */
const ADMIN_PATHS = [
    '/adapter/',
    '/js/',
    '/css/',
    // Material Icons font, referenced by css/adapter.css of admin as ../lib/fonts/material.woff2
    '/lib/fonts/',
    // the web adapter has an older materialize.css without the font-face of the Material Icons
    '/lib/css/materialize.css',
    '/lib/css/cron/',
    // adapter-settings.js decrypts the settings with it. Without it, the settings are never shown
    '/lib/js/crypto-js/',
    '/lib/js/jquery.ui.touch-punch',
    '/lib/js/ace-',
    '/lib/js/cron',
    '/lib/js/jqGrid',
];
/**
 * Whether the admin instance has to answer this request, although it does not begin with `/admin/`.
 *
 * The web instance delivers the files below `/adapter/` too: vis-2 loads the web components of the adapters from there.
 * So they do not need admin, and they are available without it, e.g. on iobroker.net.
 *
 * @param url the requested URL
 * @param adminAvailable if an admin instance is selected in the settings and can be used
 */
function isAdminFile(url, adminAvailable) {
    return ADMIN_PATHS.some(path => url.startsWith(path)) && (adminAvailable || !url.startsWith('/adapter/'));
}
//# sourceMappingURL=adminFiles.js.map