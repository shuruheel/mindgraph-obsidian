# MindGraph for Obsidian

Share chosen folders with [MindGraph](https://mindgraph.cloud) and see what relates to the note you're writing. Notes you don't share stay in your vault.

> Status: 0.1, Search only on MindGraph Cloud or your own MindGraph server.

## What it does

- **Share folders, not your vault.** Pick folders in Settings or from a folder's menu. Shared folders are **Search only**: MindGraph finds your notes by meaning. Nothing outside shared folders is sent. (**Full**, which also finds people, decisions and conflicts, comes in a later version.)
- **Related panel.** For the open note: related notes and other items in MindGraph, each opening the note it came from.
- **Ask.** Type a question and get the passages from your shared notes that answer it.
- **Keep a note private.** The "Keep this note private" command, or `mindgraph: private` in a note's properties, keeps it out, and removes it if it was shared.

## Where MindGraph runs

- **MindGraph Cloud** — sign in with your browser.
- **Another server** — a MindGraph server you run, by address and API key (https required).
- **This computer** — comes in a later version.

Sharing works only in a MindGraph Cloud organization with one member, because other members could read shared notes. The plugin checks this when it starts and every few hours, and sends nothing, searches included, until the check passes.

## Disclosures

- **Network use.** The plugin sends the text of notes in shared folders, and the questions you type, to the MindGraph server you choose. For a shared note it also sends its title and opening text as a search when you open it. Notes outside shared folders, notes reached through a symbolic link, and notes marked private are never sent. A folder shared on another device is sent from this one only after you confirm it here. Signing in to MindGraph Cloud sends your vault's name as the device's label, so you can tell devices apart in MindGraph.
- **Model providers.** MindGraph turns shared note text and your searches into search vectors with an embedding model: on MindGraph Cloud, the provider MindGraph uses; on another server, the one it is set up with.
- **Account.** MindGraph Cloud needs an account. "Another server" does not.
- **Uninstalling removes nothing from MindGraph.** To remove your notes from MindGraph first, use **Remove vault** in Settings.
- **The secret check is a backstop.** Notes that look like they hold a password or key are skipped, but the check catches common key shapes, not every secret. Don't keep secrets in shared folders.

## Install from source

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

`./scripts/install.sh` installs the build into a vault.

Releases: push an annotated tag equal to `manifest.json`'s version; `.github/workflows/release.yml` tests, builds, attests `main.js`, `manifest.json` and `styles.css`, and drafts the release.
