// @ts-check
/**
 * Message Collapser — Collapse runtime.
 * Per-message DOM: arrow injection, collapsed-state application (the single
 * write point), the decision pipeline (hidden-from-prompt > manual collapsed
 * > manual expanded > auto rules), the chat MutationObserver, and the chat
 * lifecycle handlers (CHAT_CHANGED / CHAT_DELETED).
 */

import { arrowClass, collapsedClass, previewClass, eventNamespace, getSettings, getCtx, getCurrentChatId, saveSettings, trace } from './core.js';
import {
    getMessageKeys as getMessageKeysFromState,
    isManuallyCollapsed as isManuallyCollapsedFromState,
    isManuallyExpanded as isManuallyExpandedFromState,
    setMessagesBulkToggle as setMessagesBulkToggleInState,
    migratePositionalKeysIfNeeded as migratePositionalKeysInPlace,
    migrateChatState,
} from './state.js';
import { tr } from './i18n.js';

// ── Settings / key helpers ──

// ST overloads is_system: hidden replies, tool-call records, compact /comment
// notes and SillyTavern System pages all carry it. Service records either
// have no visible action bar (smallSysMes hides .ch_name) or are not chat
// replies, so the extension leaves them alone.
const ineligibleMessageSelector = '.smallSysMes, .toolCall, [ch_name="SillyTavern System"], [type="comment"]';

export function isMessageEligible(mesElement) {
    return Boolean(mesElement && typeof mesElement.matches === 'function' && !mesElement.matches(ineligibleMessageSelector));
}

function getMessageKeys(mesElement) {
    return getMessageKeysFromState(getCtx().chat, mesElement);
}

function isManuallyCollapsed(chatId, keys) {
    if (!chatId || keys.length === 0) return false;
    const collapsed = getSettings()?.collapsedMessages;
    return keys.some((key) => isManuallyCollapsedFromState(collapsed, chatId, key));
}

function isManuallyExpanded(chatId, keys) {
    if (!chatId || keys.length === 0) return false;
    const expanded = getSettings()?.manuallyExpandedMessages;
    return keys.some((key) => isManuallyExpandedFromState(expanded, chatId, key));
}

// Persist a manual toggle for one message. ST swaps send_date per swipe, so
// every current swipe variant key is stored/cleared together.
function saveMessageToggleState(chatId, keys, collapsed) {
    if (!chatId || keys.length === 0) return;
    if (setMessagesBulkToggleInState(getSettings(), chatId, keys, collapsed)) {
        saveSettings();
    }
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
    if (!isMessageEligible(mesElement)) return false;
    const keys = getMessageKeys(mesElement);
    if (isMessageHiddenFromPrompt(mesElement)) {
        if (getSettings().autoCollapseHidden) return true;
        return isManuallyCollapsed(chatId, keys);
    }
    if (isManuallyCollapsed(chatId, keys)) return true;
    if (isManuallyExpanded(chatId, keys)) return false;
    return shouldAutoCollapse(mesElement);
}

function processMessage(mesElement, chatId) {
    const $message = $(mesElement);
    if (!isMessageEligible(mesElement)) {
        $message.removeClass(collapsedClass).removeClass(previewClass);
        $message.find('.' + arrowClass).remove();
        return;
    }
    const $arrow = ensureArrow($message);
    applyCollapsedState($message, $arrow, shouldCollapseMessage(mesElement, chatId));
}

function processMessages($messages, chatId) {
    $messages.each(function () {
        processMessage(this, chatId);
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
    // A new/streaming message changes the distance-from-end of every earlier
    // row, so the age rule must re-evaluate all rendered messages.
    if (getSettings().autoCollapseByAge) {
        processMessages($('#chat .mes'), chatId);
        return;
    }
    for (const node of nodes) {
        processMessage(node, chatId);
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
    const mesElement = $message[0];
    if (!isMessageEligible(mesElement)) return;
    const $arrow = $message.find('.' + arrowClass).first();
    const isCollapsed = $message.hasClass(collapsedClass);
    const nowCollapsed = !isCollapsed;
    applyCollapsedState($message, $arrow, nowCollapsed);

    const keys = getMessageKeys(mesElement);
    const chatId = getCurrentChatId();
    if (keys.length && chatId) {
        saveMessageToggleState(chatId, keys, nowCollapsed);
    }
}

/** Chat-scoped click handler: stops the click before ST's document `.mes` handlers (native delete mode). */
export function handleArrowClick(event) {
    const arrow = event.target?.closest?.('.' + arrowClass);
    if (!arrow) return;
    event.preventDefault();
    event.stopPropagation();
    const $message = $(arrow).closest('.mes');
    if ($message.length) toggleMessage($message);
}

// Keyboard activation of the arrow (Enter/Space) — accessibility for role=button.
export function handleArrowKeydown(event) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const arrow = event.target?.closest?.('.' + arrowClass);
    if (!arrow) return;
    event.preventDefault();
    event.stopPropagation();
    const $message = $(arrow).closest('.mes');
    if ($message.length) toggleMessage($message);
}

// ST opens the message editor by appending the textarea INSIDE .mes_text
// (messageEdit in script.js) — on a collapsed message it would be invisible
// yet focused. The click handler expands before the editor appears, and CSS
// also exempts messages containing an editor (bulk/auto actions can collapse
// during editing). Persistence is intentionally skipped: the expansion lasts
// as long as the editor is open, and onMessageUpdated (MESSAGE_UPDATED fires
// when the editor closes, both cancel and done) re-applies the pipeline decision.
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
    processMessage($message[0], getCurrentChatId());
}

function refreshMessageById(mesId) {
    const id = Number(mesId);
    if (!Number.isInteger(id) || id < 0) return;
    const node = document.querySelector(`#chat .mes[mesid="${id}"]`);
    if (node) processMessage(node, getCurrentChatId());
}

function refreshAllMessages() {
    if (!getSettings()?.isEnabled) return;
    processMessages($('#chat .mes'), getCurrentChatId());
}

// ST renders a completed message (including the end of a stream, which never
// fired childList mutations) and may have grown past the length/age rules.
export function onMessageRendered(mesId) {
    if (!getSettings()?.isEnabled) return;
    if (getSettings().autoCollapseByAge) {
        refreshAllMessages();
        return;
    }
    refreshMessageById(mesId);
}

// Swiping swaps text and send_date in place; re-evaluate the active variant.
export function onMessageSwiped(mesId) {
    if (!getSettings()?.isEnabled) return;
    refreshMessageById(mesId);
}

// Deleting shifts every following mesid, so with the age rule active the
// distance-from-end decisions of all rendered messages can change.
export function onMessageDeleted() {
    if (!getSettings()?.isEnabled) return;
    if (getSettings().autoCollapseByAge) refreshAllMessages();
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
        // mesid → message keys can only be resolved with the chat loaded, so
        // the lazy migration runs here. Fires once per chat: converted keys
        // stop being "numeric".
        const settings = getSettings();
        const collapsedChanged = migratePositionalKeysInPlace(
            settings?.collapsedMessages,
            getCtx().chat,
            chatId,
        );
        const expandedChanged = migratePositionalKeysInPlace(
            settings?.manuallyExpandedMessages,
            getCtx().chat,
            chatId,
        );
        if (collapsedChanged || expandedChanged) saveSettings();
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

// Chat renamed (ST CHAT_RENAMED carries old/new names with .jsonl). Move the
// stored per-chat state so manual collapse survives the rename.
export function onChatRenamed({ oldFileName, newFileName } = {}) {
    const stripExtension = (name) => String(name ?? '').replace(/\.jsonl$/, '');
    const oldId = stripExtension(oldFileName);
    const newId = stripExtension(newFileName);
    if (!oldId || !newId || oldId === newId) return;

    if (!migrateChatState(getSettings(), oldId, newId)) return;
    saveSettings();
    trace(`onChatRenamed: moved collapse state "${oldId}" → "${newId}"`);
    if (getSettings()?.isEnabled && newId === getCurrentChatId()) onChatChanged();
}

// ── Teardown ──

let _chatAbort = null;

// Arrow handlers live on #chat so the click bubbles to them before ST's
// document-level `.mes` handlers (native delete mode selects a message on any
// click inside it). The edit click stays delegated on document: ST must see it.
export function bindArrowHandlers() {
    $(document).off('click' + eventNamespace, '.mes_edit')
               .on('click' + eventNamespace, '.mes_edit', handleEditClick);

    _chatAbort?.abort();
    _chatAbort = null;
    const chat = document.getElementById('chat');
    if (!chat) return;
    _chatAbort = new AbortController();
    const { signal } = _chatAbort;
    chat.addEventListener('click', handleArrowClick, { signal });
    chat.addEventListener('keydown', handleArrowKeydown, { signal });
}

// Removing the extension: strip arrows and expand everything. Collapsed state
// is carried by the CSS class only (no inline display styles), so removing
// the class is enough.
function removeCollapseArrowsFromMessages() {
    $('.' + collapsedClass).removeClass(collapsedClass).removeClass(previewClass);
    $('.' + arrowClass).remove();
    stopObserver();
}

// Single cleanup point: observer, arrows, event handlers. Used by onDisable
// and by the master toggle.
export function destroy() {
    removeCollapseArrowsFromMessages();
    _chatAbort?.abort();
    _chatAbort = null;
    $(document).off(eventNamespace);
}
