// @ts-check
/**
 * Message Collapser — Bulk actions.
 * Collapse/expand by target group (prompt-hidden, user, character, system,
 * everything), exposed to the settings panel buttons and the slash commands.
 */

import { collapsedClass, getSettings, getCtx, getCurrentChatId, saveSettings } from './core.js';
import {
    getMessageKeys as getMessageKeysFromState,
    getMessageKeysFromMessage,
    isEligibleChatMessage,
    setMessagesBulkToggle as setMessagesBulkToggleInState,
    clearManualStateForChat,
} from './state.js';
import { tr } from './i18n.js';
import { ensureArrow, applyCollapsedState, isMessageHiddenFromPrompt, isMessageEligible } from './collapse.js';

function getMessageKeys(mesElement) {
    return getMessageKeysFromState(getCtx().chat, mesElement);
}

// Master-toggle gate for the programmatic entry points (panel buttons are
// unreachable while the panel is dimmed, but slash commands stay registered
// and must be no-ops while disabled).
function ensureEnabled() {
    if (getSettings()?.isEnabled) return true;
    toastr.info(tr('Message Collapser is disabled — enable it in the Extensions panel.', 'mc.toast.disabled'));
    return false;
}

// ── Prompt-hidden messages ──

function setHiddenMessagesCollapsed(collapsed) {
    // Scoped to #chat: ST keeps a .mes copy in #message_template (outside the
    // chat) that must not be processed or counted.
    const $hidden = $('#chat .mes').filter(function () {
        return isMessageEligible(this) && isMessageHiddenFromPrompt(this);
    });
    if ($hidden.length === 0) {
        toastr.info(tr(`No prompt-hidden messages to ${collapsed ? 'collapse' : 'expand'}.`, collapsed ? 'mc.toast.noHiddenCollapse' : 'mc.toast.noHiddenExpand'));
        return;
    }
    $hidden.each(function () {
        applyCollapsedState($(this), ensureArrow($(this)), collapsed);
    });

    // While the auto-hidden rule is on, the pipeline collapses these on the
    // next pass anyway and the action stays a temporary view — persisting
    // would silently resurface as manual state for anyone who later turns
    // the rule off. With the rule off hidden messages are fully manual, so
    // persist like the sender groups do or the next render reverts the action.
    if (!getSettings().autoCollapseHidden) {
        const chatId = getCurrentChatId();
        const keys = [];
        $hidden.each(function () {
            keys.push(...getMessageKeys(this));
        });
        if (chatId && keys.length > 0 && setMessagesBulkToggleInState(getSettings(), chatId, keys, collapsed)) {
            saveSettings();
        }
    }

    if (collapsed) {
        toastr.success(tr('{count} hidden message collapsed.|{count} hidden messages collapsed.', 'mc.toast.hiddenCollapsed', { count: $hidden.length }));
    } else {
        toastr.success(tr('{count} hidden message expanded.|{count} hidden messages expanded.', 'mc.toast.hiddenExpanded', { count: $hidden.length }));
    }
}

/** Collapse every prompt-hidden (is_system) message. */
export function handleCollapseHiddenClick() {
    if (!ensureEnabled()) return;
    setHiddenMessagesCollapsed(true);
}

/** Expand every prompt-hidden (is_system) message. */
export function handleExpandHiddenClick() {
    if (!ensureEnabled()) return;
    setHiddenMessagesCollapsed(false);
}

// ── Collapse/expand by sender type ──

function isMessageSender(mesElement, senderType) {
    if (senderType === 'user') return mesElement.getAttribute('is_user') === 'true';
    if (senderType === 'system') return mesElement.getAttribute('is_system') === 'true';
    if (senderType === 'character') {
        return mesElement.getAttribute('is_user') !== 'true' &&
               mesElement.getAttribute('is_system') !== 'true';
    }
    return false;
}

function setMessagesBySenderCollapsed(senderType, collapsed) {
    const $matches = $('#chat .mes').filter(function () {
        return isMessageEligible(this) && isMessageSender(this, senderType);
    });
    if ($matches.length === 0) {
        toastr.info(tr('No messages from sender {sender}.', 'mc.toast.noSenderMessages', { sender: senderType }));
        return;
    }

    const chatId = getCurrentChatId();
    const settings = chatId ? getSettings() : null;

    const keys = [];
    $matches.each(function () {
        applyCollapsedState($(this), ensureArrow($(this)), collapsed);
        keys.push(...getMessageKeys(this));
    });

    if (chatId && settings) {
        // Persist through the atomic bulk toggle that keeps the
        // collapsed > expanded priority invariant: collapse adds the keys to
        // collapsedMessages and removes ONLY those keys from
        // manuallyExpandedMessages (not the whole chat object — that would
        // wipe unrelated manual expansions of other senders); expand MUST
        // delete the keys from collapsedMessages or the next onChatChanged
        // collapses everything back.
        if (setMessagesBulkToggleInState(settings, chatId, keys, collapsed)) {
            saveSettings();
        }
    }

    if (collapsed) {
        toastr.success(tr(
            '{count} message from sender {sender} collapsed.|{count} messages from sender {sender} collapsed.',
            'mc.toast.senderCollapsed',
            { count: $matches.length, sender: senderType },
        ));
    } else {
        toastr.success(tr(
            '{count} message from sender {sender} expanded.|{count} messages from sender {sender} expanded.',
            'mc.toast.senderExpanded',
            { count: $matches.length, sender: senderType },
        ));
    }
}

export function handleCollapseUserClick()      { if (ensureEnabled()) setMessagesBySenderCollapsed('user', true); }
export function handleExpandUserClick()        { if (ensureEnabled()) setMessagesBySenderCollapsed('user', false); }
export function handleCollapseCharacterClick() { if (ensureEnabled()) setMessagesBySenderCollapsed('character', true); }
export function handleExpandCharacterClick()   { if (ensureEnabled()) setMessagesBySenderCollapsed('character', false); }
export function handleCollapseSystemClick()    { if (ensureEnabled()) setMessagesBySenderCollapsed('system', true); }
export function handleExpandSystemClick()      { if (ensureEnabled()) setMessagesBySenderCollapsed('system', false); }

// ── Expand all / collapse all ──

export function handleExpandAllClick() {
    if (!ensureEnabled()) return;
    const $collapsed = $('#chat .mes').filter(function () {
        return isMessageEligible(this) && $(this).hasClass(collapsedClass);
    });
    $collapsed.each(function () {
        applyCollapsedState($(this), ensureArrow($(this)), false);
    });

    // Clear the saved manual state of this chat. Messages collapsed as
    // is_system (prompt-hidden) will collapse again on the next load — that
    // is their own flag, not manual state; the eye icon governs it.
    const chatId = getCurrentChatId();
    if (chatId) {
        const changed = clearManualStateForChat(getSettings(), chatId);
        if (changed) saveSettings();
    }

    if ($collapsed.length > 0) {
        toastr.success(tr('{count} message expanded.|{count} messages expanded.', 'mc.toast.allExpanded', { count: $collapsed.length }));
    } else {
        toastr.info(tr('All messages are already expanded — nothing to expand.', 'mc.toast.allAlreadyExpanded'));
    }
}

export function handleCollapseAllClick() {
    if (!ensureEnabled()) return;
    const $messages = $('#chat .mes');
    let changed = 0;

    $messages.each(function () {
        if (!isMessageEligible(this)) return;
        const $message = $(this);
        if (!$message.hasClass(collapsedClass)) {
            applyCollapsedState($message, ensureArrow($message), true);
            changed++;
        }
    });

    const chatId = getCurrentChatId();
    if (chatId) {
        const settings = getSettings();
        const chat = getCtx().chat;
        if (!settings.collapsedMessages) settings.collapsedMessages = {};
        if (Array.isArray(chat)) {
            // Build the persisted map from the whole chat, not just the
            // rendered tail: chat_truncation only mounts the last N messages.
            const collapsedMap = {};
            for (const message of chat) {
                if (!isEligibleChatMessage(message)) continue;
                // is_system messages join the map only while the auto-hidden
                // rule is off (they are fully manual then); with the rule on
                // the pipeline collapses them itself and they stay out.
                if (message?.is_system && settings.autoCollapseHidden) continue;
                for (const key of getMessageKeysFromMessage(message)) {
                    collapsedMap[key] = true;
                }
            }
            settings.collapsedMessages[chatId] = collapsedMap;
        }
        // Manual expansions are obsolete: everything is collapsed now.
        if (settings.manuallyExpandedMessages?.[chatId]) {
            delete settings.manuallyExpandedMessages[chatId];
        }
        saveSettings();
    }

    if (changed > 0) {
        toastr.success(tr('{count} message collapsed.|{count} messages collapsed.', 'mc.toast.allCollapsed', { count: changed }));
    } else {
        toastr.info(tr('All messages are already collapsed — nothing to collapse.', 'mc.toast.allAlreadyCollapsed'));
    }
}
