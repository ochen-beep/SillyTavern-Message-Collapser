// @ts-check
/**
 * Message Collapser — State module.
 * Pure collapse-state logic, isolated from SillyTavern and the DOM: every
 * dependency (extension_settings, chat array, DOM element) is passed in as an
 * argument. Keeping this module dependency-free makes the persistence rules
 * (keys, manual-over-auto priority, migrations) reviewable in one place.
 */

export const defaultSettings = Object.freeze({
    isEnabled: false,
    collapsedMessages: {},
    manuallyExpandedMessages: {},
    previewMode: 'hide',        // 'hide' | 'preview'
    previewLines: 2,
    autoCollapseHidden: true,   // off = prompt-hidden messages are fully manual (no auto rule touches them)
    autoCollapseByLength: false,
    lengthThreshold: 1000,
    autoCollapseByAge: false,
    ageThreshold: 20,
});

/**
 * Create or backfill the extension's settings object with default keys.
 * Mutates in place (idempotent) and returns the settings object.
 * @param {Record<string, any>} extensionSettings ST extension_settings bag.
 * @param {string} moduleName key under extension_settings.
 */
export function buildSettings(extensionSettings, moduleName) {
    if (!extensionSettings[moduleName]) {
        extensionSettings[moduleName] = structuredClone(defaultSettings);
    }
    const settings = extensionSettings[moduleName];
    for (const key of Object.keys(defaultSettings)) {
        if (settings[key] === undefined) {
            // Clone defaults: collapsedMessages/manuallyExpandedMessages must not
            // be shared between fresh settings objects (or with defaultSettings).
            settings[key] = structuredClone(defaultSettings[key]);
        }
    }
    return settings;
}

function toDateKey(value) {
    return value === undefined || value === null || value === '' ? null : String(value);
}

/**
 * All persistent keys for one chat message.
 * ST swaps `message.send_date` with the active swipe (`syncSwipeToMes`), so a
 * single send_date is not a stable message ID. Persist every swipe variant's
 * date; the first swipe's date stays available while that swipe exists.
 * @param {any} message
 * @returns {string[]}
 */
export function getMessageKeysFromMessage(message) {
    const keys = [];
    const add = (value) => {
        const key = toDateKey(value);
        if (key && !keys.includes(key)) keys.push(key);
    };
    if (Array.isArray(message?.swipe_info)) {
        for (const info of message.swipe_info) add(info?.send_date);
    }
    add(message?.send_date);
    return keys;
}

/**
 * Keys for the message referenced by a `.mes` element's mesid attribute.
 * @param {any[]} chat
 * @param {{ getAttribute?: (name: string) => string | null } | null} mesElement
 * @returns {string[]}
 */
export function getMessageKeys(chat, mesElement) {
    const mesId = parseInt(mesElement?.getAttribute?.('mesid'));
    if (isNaN(mesId)) return [];
    return getMessageKeysFromMessage(chat?.[mesId]);
}

/**
 * Whether a chat message is a regular message the extension may fold.
 * ST sets is_system=true on hidden replies AND on service records: tool-call
 * entries, compact /comment notes, and SillyTavern System pages. Those have no
 * usable action bar (smallSysMes hides .ch_name) or are not chat replies.
 * @param {any} message
 * @returns {boolean}
 */
export function isEligibleChatMessage(message) {
    if (!message) return false;
    if (message.name === 'SillyTavern System') return false;
    const extra = message.extra;
    if (!extra || typeof extra !== 'object') return true;
    if (extra.isSmallSys === true) return false;
    if (extra.type === 'comment') return false;
    if (Array.isArray(extra.tool_invocations)) return false;
    return true;
}

/**
 * @param {Record<string, Record<string, boolean>>} collapsedMessages
 * @param {string} chatId
 * @param {string | null} key
 */
export function isManuallyCollapsed(collapsedMessages, chatId, key) {
    return Boolean(key && collapsedMessages?.[chatId]?.[key]);
}

/**
 * Persist or remove the manual collapsed state of one message. Returns true
 * when something actually changed; the caller owns saveSettingsDebounced.
 * @returns {boolean}
 */
export function saveCollapsedState(settings, chatId, key, collapsed) {
    if (!chatId || !key || !settings) return false;
    if (!settings.collapsedMessages) settings.collapsedMessages = {};
    if (!settings.collapsedMessages[chatId]) settings.collapsedMessages[chatId] = {};

    const map = settings.collapsedMessages[chatId];
    let changed = false;
    if (collapsed) {
        if (!map[key]) { map[key] = true; changed = true; }
    } else {
        if (map[key]) { delete map[key]; changed = true; }
    }
    return changed;
}

/**
 * @param {Record<string, Record<string, boolean>>} expandedMessages
 * @param {string} chatId
 * @param {string | null} key
 */
export function isManuallyExpanded(expandedMessages, chatId, key) {
    return Boolean(key && expandedMessages?.[chatId]?.[key]);
}

/**
 * Persist the manually-expanded state of one message.
 * @returns {boolean}
 */
export function saveManuallyExpandedState(settings, chatId, key, expanded) {
    if (!chatId || !key || !settings) return false;
    if (!settings.manuallyExpandedMessages) settings.manuallyExpandedMessages = {};
    if (!settings.manuallyExpandedMessages[chatId]) settings.manuallyExpandedMessages[chatId] = {};

    const map = settings.manuallyExpandedMessages[chatId];
    let changed = false;
    if (expanded) {
        if (!map[key]) { map[key] = true; changed = true; }
    } else {
        if (map[key]) { delete map[key]; changed = true; }
    }
    return changed;
}

/**
 * Atomically toggle the manual state: collapse adds to collapsedMessages and
 * removes from manuallyExpandedMessages; expand does the inverse.
 * @returns {boolean} true when either map changed.
 */
export function saveManualToggleState(settings, chatId, key, collapsed) {
    const collapsedChanged = saveCollapsedState(settings, chatId, key, collapsed);
    const expandedChanged = saveManuallyExpandedState(settings, chatId, key, !collapsed);
    return collapsedChanged || expandedChanged;
}

/**
 * Atomically toggle the manual state of a set of messages (collapse/expand by
 * sender, or one message with all its swipe keys). Returns true when at least
 * one key changed. Skips null/empty keys and never touches other chats.
 *
 * Priority invariant of shouldCollapseMessage (collapsed > expanded): on
 * expand the key MUST leave collapsedMessages, or the next onChatChanged
 * collapses the message back. Expand therefore goes through
 * saveManuallyExpandedState(expanded=true), which atomically drops the key
 * from collapsed — never through a bare write into the expanded map.
 * @returns {boolean}
 */
export function setMessagesBulkToggle(settings, chatId, keys, collapsed) {
    if (!chatId || !settings || !keys) return false;
    let changed = false;
    for (const key of keys) {
        if (!key) continue;
        if (saveManualToggleState(settings, chatId, key, collapsed)) {
            changed = true;
        }
    }
    return changed;
}

/**
 * Drop the manual state of a chat (used by Expand All).
 * @returns {boolean}
 */
export function clearManualStateForChat(settings, chatId) {
    if (!chatId || !settings) return false;
    let changed = false;
    if (settings.collapsedMessages?.[chatId]) {
        delete settings.collapsedMessages[chatId];
        changed = true;
    }
    if (settings.manuallyExpandedMessages?.[chatId]) {
        delete settings.manuallyExpandedMessages[chatId];
        changed = true;
    }
    return changed;
}

/**
 * Move stored state when ST renames a chat. Existing state under the new name
 * wins on key conflicts; the old key is removed.
 * @returns {boolean}
 */
export function migrateChatState(settings, oldChatId, newChatId) {
    if (!settings || !oldChatId || !newChatId || oldChatId === newChatId) return false;
    let changed = false;
    for (const field of ['collapsedMessages', 'manuallyExpandedMessages']) {
        const map = settings[field];
        if (!map?.[oldChatId]) continue;
        map[newChatId] = { ...map[oldChatId], ...map[newChatId] };
        delete map[oldChatId];
        changed = true;
    }
    return changed;
}

/**
 * One-time migration of the settings key after the project rename:
 * move extension_settings[legacyName] → extension_settings[moduleName].
 * Idempotent; call before the first buildSettings() so a fresh default key
 * can't shadow the legacy data.
 * @param {Record<string, any>} extensionSettings ST extension_settings bag.
 * @param {string} moduleName current settings key.
 * @param {string} legacyName pre-rename settings key.
 * @returns {boolean} true when a migration happened.
 */
export function migrateSettingsKey(extensionSettings, moduleName, legacyName) {
    if (!extensionSettings?.[legacyName]) return false;
    if (!extensionSettings[moduleName]) {
        extensionSettings[moduleName] = extensionSettings[legacyName];
    }
    delete extensionSettings[legacyName];
    return true;
}

/**
 * One-time migration of the legacy format { chatId: [ids] } → { chatId: { id: true } }.
 * @param {Record<string, any>} collapsedMessages
 * @returns {boolean} true when at least one chat was migrated.
 */
export function migrateLegacyCollapsedState(collapsedMessages) {
    if (!collapsedMessages) return false;
    let migrated = false;
    for (const chatId in collapsedMessages) {
        if (Array.isArray(collapsedMessages[chatId])) {
            const map = {};
            for (const id of collapsedMessages[chatId]) map[id] = true;
            collapsedMessages[chatId] = map;
            migrated = true;
        }
    }
    return migrated;
}

/**
 * Lazy migration of positional keys (mesid) → persistent message keys,
 * per chat. Returns true when this chat was migrated.
 *
 * A mesid is a valid index into chat, hence the 0 <= mesId < chat.length
 * guard — anything else is already a persisted key (send_date timestamps).
 * @param {Record<string, any>} collapsedMessages
 * @param {any[]} chat
 * @param {string} chatId
 * @returns {boolean}
 */
export function migratePositionalKeysIfNeeded(collapsedMessages, chat, chatId) {
    const map = collapsedMessages?.[chatId];
    if (!map || !chat) return false;

    const isPositionalKey = (key) => {
        const mesId = parseInt(key);
        return !isNaN(mesId) && mesId >= 0 && mesId < chat.length;
    };

    let needsMigration = false;
    for (const key in map) {
        if (isPositionalKey(key)) { needsMigration = true; break; }
    }
    if (!needsMigration) return false;

    const newMap = {};
    for (const key in map) {
        if (isPositionalKey(key)) {
            const mesId = parseInt(key);
            for (const messageKey of getMessageKeysFromMessage(chat[mesId])) {
                newMap[messageKey] = true;
            }
        } else {
            newMap[key] = true;
        }
    }
    collapsedMessages[chatId] = newMap;
    return true;
}
