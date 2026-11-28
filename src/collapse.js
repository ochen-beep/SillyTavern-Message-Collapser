// @ts-check
/**
 * Message Collapser — Collapse runtime.
 * Per-message DOM: arrow injection, collapsed-state application (the single
 * write point), the decision pipeline (hidden-from-prompt > manual collapsed
 * > manual expanded > auto rules), the chat MutationObserver, and the chat
 * lifecycle handlers (CHAT_CHANGED / CHAT_DELETED).
 */

import { arrowClass, collapsedClass, previewClass, eventNamespace, getSettings, getCtx, saveSettings, trace } from './core.js';
import {
    getStableMessageKey as getStableMessageKeyFromState,
    isManuallyCollapsed as isManuallyCollapsedFromState,
    isManuallyExpanded as isManuallyExpandedFromState,
    saveManualToggleState as saveManualToggleStateToState,
    migratePositionalKeysIfNeeded as migratePositionalKeysInPlace,
} from './state.js';
import { tr } from './i18n.js';

// ── Settings / key helpers ──

function getCurrentChatId() {
    return getCtx().chatId ?? null;
}

// Stable message key. mesid is a position in the chat array and drifts on
// deletion/reordering: removing message #3 silently shifts every collapsed
// flag below it. send_date is a timestamp ST stamps on message birth
// (getMessageTimeStamp) and never changes afterwards; unique within a chat.
// When send_date is unexpectedly missing, return null and DO NOT persist —
// visual effect only for the current session, no garbage in settings.
function getStableMessageKey(mesElement) {
    return getStableMessageKeyFromState(getCtx().chat, mesElement);
}

function isManuallyCollapsed(chatId, key) {
    return isManuallyCollapsedFromState(getSettings()?.collapsedMessages, chatId, key);
}

function isManuallyExpanded(chatId, key) {
    return isManuallyExpandedFromState(getSettings()?.manuallyExpandedMessages, chatId, key);
}

// Persist the manual collapsed/expanded state of one message. Collapse drops
// the key from manuallyExpandedMessages and expand from collapsedMessages, so
// a manual choice always overrides auto-collapse.
function saveManualToggleState(chatId, key, collapsed) {
    const changed = saveManualToggleStateToState(getSettings(), chatId, key, collapsed);
    if (changed) saveSettings();
}

// ── DOM primitives ──

// ST filters messages by chat[mesId].is_system and mirrors it into the .mes
// attribute in hideChatMessageRange (see .mes:not([is_system="true"]) in
// script.js). A direct getAttribute is the cheap (no reflow) source of truth.
export function isMessageHiddenFromPrompt(mesElement) {
    return mesElement.getAttribute('is_system') === 'true';
}

// Idempotently add the arrow button to a message's action bar. The extension
// class is unique, so .find() is safe and covers both placements (inside
// .mes_buttons or directly under .mes). role/tabindex/aria enable keyboard
// activation (see handleArrowKeydown).
export function ensureArrow($message) {
    let $arrow = $message.find('.' + arrowClass).first();
    if ($arrow.length === 0) {
        $arrow = $(`<div class="mes_button ${arrowClass}" role="button" tabindex="0" aria-expanded="true" title="${tr('Collapse or expand this message', 'mc.arrow.title')}"><i class="fas fa-chevron-up"></i></div>`);
        const $buttons = $message.find('.mes_buttons');
        ($buttons.length ? $buttons : $message).prepend($arrow);
    }
    return $arrow;
}

// Apply the collapsed state via class + icon + ARIA. Single write point.
// fa-chevron-up = expanded ("collapse"), fa-chevron-down = collapsed ("expand").
// With preview mode on, collapsed messages show the first N lines.
export function applyCollapsedState($message, $arrow, collapsed) {
    const usePreview = collapsed && getSettings().previewMode === 'preview';
    $message.toggleClass(collapsedClass, collapsed);
    $message.toggleClass(previewClass, usePreview);
    if ($arrow.length) {
        $arrow.attr('aria-expanded', collapsed ? 'false' : 'true')
              .find('i').toggleClass('fa-chevron-up', !collapsed)
                        .toggleClass('fa-chevron-down', collapsed);
    }
}

// ── Decision pipeline ──

// Auto-collapse by message length and/or age (distance from the chat end).
// Never persisted — recomputed on every render.
function shouldAutoCollapse(mesElement) {
    const settings = getSettings();
    if (!settings.autoCollapseByLength && !settings.autoCollapseByAge) return false;

    const mesId = parseInt(mesElement.getAttribute('mesid'));
    if (isNaN(mesId)) return false;
    const message = getCtx().chat?.[mesId];
    if (!message) return false;

    if (settings.autoCollapseByLength && message.mes && message.mes.length >= settings.lengthThreshold) {
        return true;
    }

    if (settings.autoCollapseByAge) {
        const chat = getCtx().chat;
        if (chat && chat.length - mesId - 1 >= settings.ageThreshold) {
            return true;
        }
    }

    return false;
}

// Decision for a single message. Priority:
// 1. Messages excluded from the prompt (is_system) — collapsed while the
//    auto-hidden rule is on (the eye icon governs; manual states are ignored).
//    With the rule off they are fully manual: only a persisted manual collapse
//    applies, and even the length/age rules are skipped — hidden messages are
//    usually long, so the length rule would silently re-collapse them.
// 2. Manually collapsed — collapsed.
// 3. Manually expanded — expanded (overrides auto-collapse).
// 4. Auto-collapse rules.
function shouldCollapseMessage(mesElement, chatId) {
    const key = getStableMessageKey(mesElement);
    if (isMessageHiddenFromPrompt(mesElement)) {
        if (getSettings().autoCollapseHidden) return true;
        return !!chatId && isManuallyCollapsed(chatId, key);
    }
    if (!!chatId && isManuallyCollapsed(chatId, key)) return true;
    if (!!chatId && isManuallyExpanded(chatId, key)) return false;
    return shouldAutoCollapse(mesElement);
}

function processMessages($messages, chatId) {
    $messages.each(function () {
        const $message = $(this);
        const $arrow = ensureArrow($message);
        applyCollapsedState($message, $arrow, shouldCollapseMessage(this, chatId));
    });
}

// ── Observer ──

// Two observers, one pending set. The childList observer adds arrows to
// freshly rendered messages (streaming, chat switch); the is_system observer
// re-evaluates messages whose prompt-hidden state changed (/hide, /unhide,
// the eye icon — ST fires no event for hiding, hideChatMessageRange only
// rewrites the attribute on existing nodes). Both coalesce into a single
// flush per tick via queueMicrotask — a full chat rebuild is one batch,
// not N callbacks.
//
// NOTE: on a chat switch nodes arrive both via the MutationObserver and are
// processed synchronously in onChatChanged(). onChatChanged resets the
// pending set, otherwise the same nodes would run through _flushPendingNodes
// a second time (double work on long chats). The Set deduplicates nodes that
// arrive in several mutations.

let _collapserObserver = null;
let _hiddenStateObserver = null;
let _pendingNodes = new Set();
let _flushScheduled = false;

// childList records carry the .mes node in addedNodes; attribute records
// carry it as mutation.target. Guarded here once: with subtree on, non-.mes
// descendants would otherwise slip into the set.
function _queueMessageNode(node) {
    if (node.nodeType === 1 && node.classList && node.classList.contains('mes')) {
        _pendingNodes.add(node);
    }
}

function _scheduleFlush() {
    if (_pendingNodes.size > 0 && !_flushScheduled) {
        _flushScheduled = true;
        queueMicrotask(_flushPendingNodes);
    }
}

function _flushPendingNodes() {
    _flushScheduled = false;
    if (_pendingNodes.size === 0) return;
    const nodes = _pendingNodes;
    _pendingNodes = new Set();
    const chatId = getCurrentChatId();
    for (const node of nodes) {
        const $message = $(node);
        const $arrow = ensureArrow($message);
        applyCollapsedState($message, $arrow, shouldCollapseMessage(node, chatId));
    }
}

export function startObserver() {
    if (_collapserObserver) return;
    const chat = document.getElementById('chat');
    if (!chat) return;
    _collapserObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes) {
                _queueMessageNode(node);
            }
        }
        _scheduleFlush();
    });
    _collapserObserver.observe(chat, { childList: true });

    // A separate subtree observer scoped to is_system flips only:
    // attributeFilter is applied by the browser itself, so this stays silent
    // for streaming text updates and for this extension's own class/aria
    // writes (applying the collapsed state cannot feed back into it), and
    // childList stays off here so the render-path semantics of the childList
    // observer above are unchanged.
    _hiddenStateObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            _queueMessageNode(mutation.target);
        }
        _scheduleFlush();
    });
    _hiddenStateObserver.observe(chat, { attributes: true, attributeFilter: ['is_system'], subtree: true });
}

function stopObserver() {
    if (_collapserObserver) {
        _collapserObserver.disconnect();
        _collapserObserver = null;
    }
    if (_hiddenStateObserver) {
        _hiddenStateObserver.disconnect();
        _hiddenStateObserver = null;
    }
    _pendingNodes = new Set();
    _flushScheduled = false;
}

// ── Toggle / handlers ──

function toggleMessage($message) {
    const $arrow = $message.find('.' + arrowClass).first();
    const isCollapsed = $message.hasClass(collapsedClass);
    const nowCollapsed = !isCollapsed;
    applyCollapsedState($message, $arrow, nowCollapsed);

    const key = getStableMessageKey($message[0]);
    const chatId = getCurrentChatId();
    if (key && chatId) {
        saveManualToggleState(chatId, key, nowCollapsed);
    }
}

/** Delegated click handler: the target may be the inner <i>, so climb from the closest arrow to the message. */
export function handleArrowClick(event) {
    const $arrow = $(event.target).closest('.' + arrowClass);
    const $message = $arrow.closest('.mes');
    if ($message.length) toggleMessage($message);
}

// Keyboard activation of the arrow (Enter/Space) — accessibility for role=button.
export function handleArrowKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const $arrow = $(event.target).closest('.' + arrowClass);
    if (!$arrow.length) return;
    event.preventDefault();
    const $message = $arrow.closest('.mes');
    if ($message.length) toggleMessage($message);
}

// ST opens the message editor by appending the textarea INSIDE .mes_text
// (messageEdit in script.js) — on a collapsed message it would be invisible
// yet focused (blind typing; the Escape handler's :visible check fails too).
// ST leaves no "editing" marker class on .mes, so CSS alone cannot exempt edit
// mode: expanding the message for the duration of the edit is the only
// reliable fix. messageEdit() has exactly one entry point — the delegated
// click on .mes_edit — so this handler covers it all.
// Persistence is intentionally skipped: the expansion lasts exactly as long as
// the editor is open, and onMessageUpdated (MESSAGE_UPDATED fires when the
// editor closes, both cancel and done) re-applies the pipeline decision.
function handleEditClick(event) {
    const $message = $(event.target).closest('.mes');
    if ($message.length && $message.hasClass(collapsedClass)) {
        applyCollapsedState($message, $message.find('.' + arrowClass).first(), false);
    }
}

// Editor closed (ST MESSAGE_UPDATED, emitted by messageEditCancel and
// messageEditDone after the message has been re-rendered). Re-apply the
// decision so a message auto-expanded for the edit returns to its rule-based
// state: manually/auto collapsed messages fold back, expanded ones stay.
// The #curEditTextarea guard makes this a no-op if some other extension emits
// MESSAGE_UPDATED mid-edit (ST itself emits only after removing the editor).
// Idempotent for anything else — it just re-applies the pipeline state.
export function onMessageUpdated(mesId) {
    if (!getSettings()?.isEnabled) return;
    const $message = $(`#chat .mes[mesid="${mesId}"]`);
    if ($message.length === 0 || $message.find('#curEditTextarea').length > 0) return;
    const $arrow = ensureArrow($message);
    applyCollapsedState($message, $arrow, shouldCollapseMessage($message[0], getCurrentChatId()));
}

/** Toggle a specific message by mesid. Used by /mc-toggle. */
export function toggleMessageByMesId(mesId) {
    // No-op while the master toggle is off (slash commands stay registered).
    if (!getSettings()?.isEnabled) {
        toastr.info(tr('Message Collapser is disabled — enable it in the Extensions panel.', 'mc.toast.disabled'));
        return;
    }
    const $message = $(`#chat .mes[mesid="${mesId}"]`);
    if ($message.length === 0) {
        toastr.warning(tr('Message with mesid {mesId} not found.', 'mc.toast.messageNotFound', { mesId }));
        return;
    }
    toggleMessage($message);
}

// ── Chat lifecycle ──

// Chat loaded/switched (ST CHAT_CHANGED). One pass over .mes inserts arrows
// and applies the initial state: prompt-excluded and manually collapsed
// messages collapsed, everything else expanded.
export function onChatChanged() {
    if (!getSettings()?.isEnabled) return;
    const chatId = getCurrentChatId();
    if (chatId) {
        // mesid → send_date can only be resolved with the chat loaded, so the
        // lazy migration runs here. Fires once per chat: converted keys stop
        // being "numeric".
        const changed = migratePositionalKeysInPlace(
            getSettings()?.collapsedMessages,
            getCtx().chat,
            chatId,
        );
        if (changed) saveSettings();
    }

    // The synchronous pass already covers every current .mes; drop the
    // observer queue or the same nodes would flush a second time.
    _pendingNodes = new Set();
    _flushScheduled = false;

    // Scoped to #chat: ST keeps a .mes copy in #message_template (outside the
    // chat) that must not get arrows or collapsed state.
    processMessages($('#chat .mes'), chatId);
}

// Chat deleted (ST CHAT_DELETED). Drop the saved collapse state of the
// deleted chat so collapsedMessages doesn't grow forever. ST passes the chat
// file name without .jsonl — the same key we persist under
// (characters[chatId].chat / getCurrentChatId()).
export function onChatDeleted(chatId) {
    const settings = getSettings();
    if (!chatId) return;
    let changed = false;
    if (settings?.collapsedMessages?.[chatId]) {
        delete settings.collapsedMessages[chatId];
        changed = true;
    }
    if (settings?.manuallyExpandedMessages?.[chatId]) {
        delete settings.manuallyExpandedMessages[chatId];
        changed = true;
    }
    if (changed) {
        saveSettings();
        trace(`onChatDeleted: dropped collapse state for "${chatId}"`);
    }
}

// ── Teardown ──

// Delegated document handlers for the collapse arrows and the ST edit button
// (click + keyboard). Idempotent: .off(ns) before .on(ns). Called from init
// and again on every master-toggle re-enable — destroy() wipes them via
// $(document).off(ns), so binding only at init would leave arrow clicks dead
// after off→on.
export function bindArrowHandlers() {
    $(document).off('click' + eventNamespace, '.' + arrowClass)
               .on('click' + eventNamespace, '.' + arrowClass, handleArrowClick);
    $(document).off('keydown' + eventNamespace, '.' + arrowClass)
               .on('keydown' + eventNamespace, '.' + arrowClass, handleArrowKeydown);
    $(document).off('click' + eventNamespace, '.mes_edit')
               .on('click' + eventNamespace, '.mes_edit', handleEditClick);
}

// Removing the extension: strip arrows and expand everything. Collapsed state
// is carried by the CSS class only (no inline display styles), so removing
// the class is enough.
function removeCollapseArrowsFromMessages() {
    $('.' + collapsedClass).removeClass(collapsedClass);
    $('.' + arrowClass).remove();
    stopObserver();
}

// Single cleanup point: observer, arrows, delegated document handlers. Used
// by onDisable and by the master toggle.
export function destroy() {
    removeCollapseArrowsFromMessages();
    $(document).off(eventNamespace);
}
