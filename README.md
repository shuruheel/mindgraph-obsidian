# MindGraph for Obsidian

Share chosen folders with [MindGraph](https://mindgraph.cloud) and see what relates to the note you're writing. Notes you don't share stay in your vault.

> Status: 0.2, Search only and Full on MindGraph Cloud or your own MindGraph server.

## What it does

- **Share folders, not your vault.** Pick folders in Settings or from a folder's menu, and choose how each is read. Nothing outside shared folders is sent.
  - **Search only**: MindGraph finds your notes by meaning. Free on MindGraph Cloud.
  - **Full**: MindGraph also reads each note for the people, decisions, claims and open questions in it, and finds where your notes disagree. On MindGraph Cloud this uses credits; the share dialog shows an estimate first. An edited note is read again after it has been left alone for 30 minutes.
- **Related panel.** For the open note: conflicts, related notes and other items in MindGraph, and, for a Full note, what MindGraph took from it. Each item opens the note it came from, at the passage.
- **Ask.** Type a question and get the passages from your shared notes that answer it.
- **Keep a note private.** The "Keep this note private" command, or `mindgraph: private` in a note's properties, keeps it out, and removes it if it was shared.

## Where MindGraph runs

- **MindGraph Cloud** — sign in with your browser.
- **Another server** — a MindGraph server you run, by address and API key (https required).
- **This computer** — comes in a later version.

Sharing works only in a MindGraph Cloud organization with one member, because other members could read shared notes. The plugin checks this when it starts and every few hours, and sends nothing, searches included, until the check passes.

## Disclosures

- **Network use.** The plugin sends the text of notes in shared folders, and the questions you type, to the MindGraph server you choose. For a shared note it also sends its title and opening text as a search when you open it. Notes outside shared folders, notes reached through a symbolic link, and notes marked private are never sent. A folder shared on another device is sent from this one only after you confirm it here. Signing in to MindGraph Cloud sends your vault's name as the device's label, so you can tell devices apart in MindGraph.
- **Model providers.** MindGraph turns shared note text and your searches into search vectors with an embedding model, and reads Full notes with language models: on MindGraph Cloud, the providers MindGraph uses; on another server, the ones it is set up with.
- **Where Full notes go.** A Full note is stored in MindGraph as a document in your personal space, with its name as the title. MindGraph doesn't send its title to outside services and doesn't add it to shared wiki articles.
- **Account.** MindGraph Cloud needs an account. "Another server" does not.
- **Payments.** The plugin is free, and so is Search only on MindGraph Cloud. Full on MindGraph Cloud uses credits from your MindGraph account, which you can buy in MindGraph. On your own server, Full costs what that server's model providers charge.
- **Uninstalling removes nothing from MindGraph.** To remove your notes from MindGraph first, use **Remove vault** in Settings.
- **Files.** The plugin lists and reads only the notes in shared folders, through Obsidian's vault API; choosing a folder to share lists folders, not notes. On desktop it also asks the file system for the real location of those notes, so a note reached through a symbolic link, which can point outside the vault, is never sent. That one call reads no file contents, and the plugin writes no files.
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
