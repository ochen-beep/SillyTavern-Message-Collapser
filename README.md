# Message Collapser

A [SillyTavern](https://docs.sillytavern.app/) extension that adds a collapse toggle to every regular message's action bar — next to edit, copy, and the other buttons. Collapsed messages hide their content (or show a short preview), and the choice survives reloads.

**English** · [Русский](USER_GUIDE.md)

> This extension is a rework of [InspectorCaracal/Message_Collapser](https://github.com/InspectorCaracal/Message_Collapser).

## Features

- **Chevron button on every regular message** — click it to collapse or expand the message. Works from the keyboard too: `Tab` to reach the button, `Enter` or `Space` to press it.
- **Two display modes** — a collapsed message can hide completely or show a few preview lines (1–10, your choice).
- **Auto-collapse** (optional):
  - messages hidden from the prompt (eye icon) collapse on their own;
  - collapse messages longer than a set number of characters;
  - collapse messages that are too far from the end of the chat.
- **Bulk actions** — collapse or expand everything at once, only prompt-hidden messages, or all messages of a sender (user / character / system). Available as buttons in the settings panel and as slash commands.
- **Everything is remembered** — manual collapse and expand is saved per chat and restored on reload, including across swipes, deletions and reordering.
- **Master toggle** — turn the extension off without uninstalling it.
- **English and Russian UI.**

## Requirements

- SillyTavern **1.12.0** or newer.

## Installation

### From a git repository

1. Open **Extensions → Manage Extensions** in SillyTavern.
2. Paste the repository URL — **https://github.com/ochen-beep/SillyTavern-Message-Collapser** — into the *Install extension* field and press **Install**.
3. Reload SillyTavern and make sure **Message Collapser** is enabled in the extensions list.

### Manually

1. Copy the extension files into a new folder under `data/<user-handle>/extensions/`.
2. Restart SillyTavern, then enable **Message Collapser** in **Manage Extensions**.

## Usage

1. Open the **Message Collapser** block in the **Extensions** panel and enable it.
2. Click the chevron on any regular message to collapse or expand it.
3. Under **View**, pick how collapsed messages look: hidden completely, or showing a few preview lines.
4. Under **Automation**, decide what collapses on its own: prompt-hidden messages (on by default), long messages, old messages — or nothing.
5. Under **Manual control**, use the Collapse / Expand buttons for bulk actions.

## Slash Commands

- `/mc-collapse [all|hidden|user|character|system]` — collapse the target group
- `/mc-expand [all|hidden|user|character|system]` — expand the target group
- `/mc-toggle <mesid>` — toggle collapse for a specific message

Aliases: `/mcc`, `/mce`, `/mct`.

## Good to know

- Manual collapse and expand is remembered per chat. It stays attached to the right message even if you swipe it, delete or reorder other messages.
- Service records — compact system notes, tool calls, comments and SillyTavern System pages — are left untouched: SillyTavern marks them with the same `is_system` flag as prompt-hidden replies, but they are not regular chat messages.
- While **Automation → Auto-collapse hidden from prompt** is on, the eye icon governs those messages: hiding one collapses it immediately (and on every chat load), and expanding it by hand is temporary. Turn the toggle off if you prefer to manage such messages yourself.
- If a message was collapsed automatically (length/age rule), just expand it by hand — your choice is remembered and it will stay expanded.
- A detailed Russian guide is available in [USER_GUIDE.md](USER_GUIDE.md).

## License

[AGPL-3.0](LICENSE)
