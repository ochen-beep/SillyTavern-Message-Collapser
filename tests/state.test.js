import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    defaultSettings,
    buildSettings,
    getMessageKeysFromMessage,
    getMessageKeys,
    isEligibleChatMessage,
    saveManualToggleState,
    setMessagesBulkToggle,
    migrateChatState,
    migratePositionalKeysIfNeeded,
} from '../src/state.js';

function makeMesElement(mesid) {
    return {
        getAttribute(name) {
            return name === 'mesid' ? String(mesid) : null;
        },
    };
}

describe('buildSettings', () => {
    it('does not share nested maps between fresh settings or defaultSettings', () => {
        const first = buildSettings({}, 'mc');
        first.collapsedMessages.chat1 = { '1000': true };
        const second = buildSettings({}, 'mc');
        assert.deepEqual(second.collapsedMessages, {});
        assert.deepEqual(defaultSettings.collapsedMessages, {});
    });

    it('backfills missing nested maps without replacing existing data', () => {
        const existing = { chat1: { '1000': true } };
        const settings = buildSettings({ mc: { collapsedMessages: existing } }, 'mc');
        assert.equal(settings.collapsedMessages, existing);
        assert.deepEqual(settings.manuallyExpandedMessages, {});
    });
});

describe('message keys', () => {
    it('collects every swipe variant date, deduplicated', () => {
        const message = {
            send_date: 'B',
            swipe_info: [{ send_date: 'A' }, { send_date: 'B' }, { send_date: 'C' }],
        };
        assert.deepEqual(getMessageKeysFromMessage(message), ['A', 'B', 'C']);
    });

    it('falls back to active send_date without swipe_info', () => {
        assert.deepEqual(getMessageKeysFromMessage({ send_date: 'A' }), ['A']);
    });

    it('returns no keys without dates and handles missing messages', () => {
        assert.deepEqual(getMessageKeysFromMessage({}), []);
        assert.deepEqual(getMessageKeysFromMessage(undefined), []);
    });

    it('resolves keys from a .mes element mesid', () => {
        const chat = [{ send_date: 'A', swipe_info: [{ send_date: 'A' }, { send_date: 'B' }] }];
        assert.deepEqual(getMessageKeys(chat, makeMesElement(0)), ['A', 'B']);
        assert.deepEqual(getMessageKeys(chat, makeMesElement('nope')), []);
        assert.deepEqual(getMessageKeys(undefined, makeMesElement(0)), []);
    });
});

describe('isEligibleChatMessage', () => {
    it('accepts regular and prompt-hidden replies', () => {
        assert.equal(isEligibleChatMessage({ mes: 'hi', is_user: true }), true);
        assert.equal(isEligibleChatMessage({ mes: 'hidden', is_system: true, extra: {} }), true);
    });

    it('rejects service records that reuse is_system', () => {
        assert.equal(isEligibleChatMessage({ name: 'SillyTavern System', is_system: true }), false);
        assert.equal(isEligibleChatMessage({ is_system: true, extra: { isSmallSys: true } }), false);
        assert.equal(isEligibleChatMessage({ is_system: true, extra: { type: 'comment' } }), false);
        assert.equal(isEligibleChatMessage({ is_system: true, extra: { tool_invocations: [] } }), false);
        assert.equal(isEligibleChatMessage(undefined), false);
    });
});

describe('bulk toggle aliases', () => {
    it('expand clears every variant key so an old alias cannot keep it collapsed', () => {
        const settings = {
            collapsedMessages: { chat1: { old: true, current: true } },
            manuallyExpandedMessages: {},
        };
        const changed = setMessagesBulkToggle(settings, 'chat1', ['old', 'current'], false);
        assert.equal(changed, true);
        assert.equal('old' in settings.collapsedMessages.chat1, false);
        assert.equal('current' in settings.collapsedMessages.chat1, false);
        assert.equal(settings.manuallyExpandedMessages.chat1.old, true);
        assert.equal(settings.manuallyExpandedMessages.chat1.current, true);
    });

    it('collapse clears opposite keys and keeps unrelated chat state', () => {
        const settings = {
            collapsedMessages: { chat2: { x: true } },
            manuallyExpandedMessages: { chat1: { a: true, other: true } },
        };
        saveManualToggleState(settings, 'chat1', 'a', true);
        setMessagesBulkToggle(settings, 'chat1', ['a', 'b'], true);
        assert.equal(settings.collapsedMessages.chat1.a, true);
        assert.equal(settings.collapsedMessages.chat1.b, true);
        assert.equal('a' in settings.manuallyExpandedMessages.chat1, false);
        assert.equal(settings.manuallyExpandedMessages.chat1.other, true);
        assert.equal(settings.collapsedMessages.chat2.x, true);
    });
});

describe('migrations', () => {
    it('maps positional mesid keys to every swipe variant date', () => {
        const map = { chat1: { '0': true } };
        const chat = [{ send_date: 'A', swipe_info: [{ send_date: 'A' }, { send_date: 'B' }] }];
        assert.equal(migratePositionalKeysIfNeeded(map, chat, 'chat1'), true);
        assert.deepEqual(map.chat1, { A: true, B: true });
    });

    it('moves both state maps on chat rename and lets new-name data win', () => {
        const settings = {
            collapsedMessages: { old: { a: true, b: true }, keep: { z: true } },
            manuallyExpandedMessages: { old: { c: true } },
        };
        assert.equal(migrateChatState(settings, 'old', 'new'), true);
        assert.equal(settings.collapsedMessages.old, undefined);
        assert.equal(settings.collapsedMessages.new.a, true);
        assert.equal(settings.manuallyExpandedMessages.old, undefined);
        assert.equal(settings.manuallyExpandedMessages.new.c, true);
        assert.equal(settings.collapsedMessages.keep.z, true);

        const both = {
            collapsedMessages: { old: { a: true, b: true }, new: { a: false, c: true } },
        };
        migrateChatState(both, 'old', 'new');
        assert.deepEqual(both.collapsedMessages.new, { a: false, b: true, c: true });
    });

    it('ignores rename when source is missing or names match', () => {
        const settings = { collapsedMessages: {} };
        assert.equal(migrateChatState(settings, 'missing', 'new'), false);
        assert.equal(migrateChatState(settings, 'same', 'same'), false);
    });
});
