'use strict';
/**
 * Unit tests for what the adapter reports to the system health of admin (message `getHealth`).
 *
 * Needs a build first: `npm run build` (or `tsc -p tsconfig.build.json`).
 */
const assert = require('node:assert/strict');
const { healthFindings } = require('../build/lib/health');

const HOST = 'raspi';
/** An instance the cloud can use */
const usable = { common: { enabled: true, host: HOST }, native: { auth: false, secure: false } };
const fine = {
    loginRejected: false,
    server: 'iobroker.pro',
    host: HOST,
    targets: [
        { name: 'web', instance: 'system.adapter.web.0', obj: usable },
        { name: 'admin', instance: false, obj: null },
        { name: 'lovelace', instance: false, obj: null },
    ],
};

describe('Findings for the system health of admin', () => {
    it('reports nothing while all is well', () => {
        assert.deepEqual(healthFindings(fine), []);
        // not connecting yet: the instances are not checked
        assert.deepEqual(healthFindings({ ...fine, targets: [] }), []);
    });

    it('reports a rejected login, with the other server', () => {
        const [finding] = healthFindings({ ...fine, loginRejected: true, targets: [] });
        assert.equal(finding.check, 'loginRejected');
        assert.equal(finding.severity, 'error');
        assert.equal(finding.lens, 'config');
        assert.equal(
            finding.message.en,
            'The cloud adapter cannot log in to iobroker.pro: wrong user name or password, or the account is on iobroker.net',
        );
        const [net] = healthFindings({ ...fine, loginRejected: true, server: 'iobroker.net', targets: [] });
        assert.ok(net.message.de.includes('bei iobroker.net anmelden') && net.message.de.endsWith('auf iobroker.pro'));
    });

    it('reports the end of the free remote access, with the announcement', () => {
        const findings = healthFindings({ ...fine, server: 'iobroker.net', freeAccessEnds: true });
        assert.deepEqual(
            findings.map(f => [f.check, f.severity, f.link]),
            [['freeAccessEnds', 'warning', 'https://forum.iobroker.net/topic/86214']],
        );
        assert.ok(findings[0].message.de.includes('endet am 28.02.2027'));
    });

    it('reports a web instance that is not selected, but not a missing admin or lovelace', () => {
        const findings = healthFindings({
            ...fine,
            targets: [{ name: 'web', instance: '', obj: null }, ...fine.targets.slice(1)],
        });
        assert.deepEqual(
            findings.map(f => [f.check, f.severity, f.subject]),
            [['targetInstanceUnavailable', 'warning', undefined]],
        );
        assert.equal(findings[0].message.en, 'No web instance is selected in the settings of the cloud adapter');
    });

    it('tells why the cloud cannot use an instance, one finding per instance', () => {
        const findings = healthFindings({
            ...fine,
            targets: [
                { name: 'web', instance: 'system.adapter.web.1', obj: null },
                {
                    name: 'admin',
                    instance: 'system.adapter.admin.1',
                    // authentication first: enabling it would not help
                    obj: { common: { enabled: false, host: HOST }, native: { auth: true } },
                },
                {
                    name: 'lovelace',
                    instance: 'system.adapter.lovelace.0',
                    obj: { ...usable, common: { enabled: false, host: HOST } },
                },
            ],
        });
        assert.deepEqual(
            findings.map(f => [f.subject, f.message.en]),
            [
                ['web.1', 'The cloud adapter forwards to web.1, but this instance does not exist'],
                [
                    'admin.1',
                    'The cloud adapter forwards to admin.1, but this instance requires a login. Create an extra instance without authentication for the cloud',
                ],
                ['lovelace.0', 'The cloud adapter forwards to lovelace.0, but this instance is disabled'],
            ],
        );
    });

    it('reports an instance with HTTPS or on another host', () => {
        const [secure] = healthFindings({
            ...fine,
            targets: [{ name: 'web', instance: 'system.adapter.web.0', obj: { ...usable, native: { secure: true } } }],
        });
        assert.ok(secure.message.en.includes('uses HTTPS'));
        const [other] = healthFindings({
            ...fine,
            targets: [
                {
                    name: 'web',
                    instance: 'system.adapter.web.0',
                    obj: { ...usable, common: { enabled: true, host: 'nas' } },
                },
            ],
        });
        assert.equal(
            other.message.en,
            'The cloud adapter forwards to web.0, but this instance runs on another host (nas)',
        );
    });

    it('has every text in every language', () => {
        const findings = healthFindings({
            ...fine,
            loginRejected: true,
            freeAccessEnds: true,
            targets: [
                { name: 'web', instance: '', obj: null },
                { name: 'admin', instance: 'system.adapter.admin.1', obj: null },
                {
                    name: 'lovelace',
                    instance: 'system.adapter.lovelace.0',
                    obj: { ...usable, native: { secure: true } },
                },
            ],
        });
        assert.equal(findings.length, 5);
        for (const finding of findings) {
            for (const texts of [finding.title, finding.message]) {
                assert.equal(Object.keys(texts).length, 11);
                assert.ok(Object.values(texts).every(text => text && !/%[so]/.test(text)));
            }
        }
    });
});
