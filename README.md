# MindGraph for Obsidian

Share chosen folders with [MindGraph](https://mindgraph.cloud) and see what relates to the note you're writing: conflicts first, then people, decisions and other notes. Notes you don't share stay in your vault.

> Status: in development. Not yet in the community directory.

## What it does

- **Share folders, not your vault.** Pick folders in Settings or from a folder's menu. Each shared folder is **Search only** (find notes by meaning) or **Full** (also people, decisions and conflicts). Nothing outside shared folders is sent.
- **Related panel.** For the open note: conflicts, related items and other notes, each opening the note it came from.
- **Ask.** Type a question and get the passages from your shared notes that answer it.
- **Keep a note private.** The "Keep this note private" command, or `mindgraph: private` in a note's properties, keeps it out, and removes it if it was shared.

## Where MindGraph runs

- **MindGraph Cloud** — sign in with your browser.
- **Another server** — a MindGraph server you run, by address and API key (https required).
- **This computer** — MindGraph installed on this computer. The plugin never installs it.

## Disclosures

- **Network use.** The plugin sends the text of notes in shared folders, and the questions you type, to the MindGraph server you choose. For a shared note it also sends its title and opening text as a search when you open it. Notes outside shared folders, or marked private, are never sent.
- **Model providers.** With **Full**, MindGraph sends note text to a language model to read it: on MindGraph Cloud, the providers MindGraph uses; on this computer, the provider whose key you give it.
- **Account.** MindGraph Cloud needs an account. "Another server" and "This computer" do not.
- **Files outside the vault.** With "This computer", the plugin reads one file outside the vault, MindGraph's access token, so it can talk to MindGraph on this computer.
- **Uninstalling removes nothing from MindGraph.** To remove your notes from MindGraph first, use **Remove vault** in Settings.
- **The secret check is a backstop.** Notes that look like they hold a password or key are skipped, but the check catches common key shapes, not every secret. Don't keep secrets in shared folders.

## Install before the directory listing

On the computer where Obsidian runs, with Node.js 20 or later:

```bash
gh repo clone shuruheel/mindgraph-obsidian && cd mindgraph-obsidian
./scripts/install.sh            # or: ./scripts/install.sh /path/to/vault
```

It builds the plugin, copies it into the vault's `.obsidian/plugins/mindgraph/` and turns it on.
Restart Obsidian afterwards. Run it again after `git pull` to update.

## Development

```bash
npm install
npm test
npm run build   # writes main.js
```

Copy `main.js` and `manifest.json` into `<vault>/.obsidian/plugins/mindgraph/` to try it.

Spec: `docs/plans/obsidian-plugin.md` in the MindGraph workspace.
