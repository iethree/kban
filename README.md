# kban

A small real-time kanban board on Cloudflare Workers. No accounts: create a project, share the
`/p/<name>/<id>` link, and anyone with it can view and edit live. Each project has a board, a list view
grouped into collapsible status sections, and a flat list of Markdown documents. AI agents can work with
it through the `kban` CLI or a plain HTTP API.

Only the id in a project URL matters. The name before it is a slug of the project title that follows
renames, and `/p/<id>` works too. Project ids are UUIDs internally (they name the Durable Object); URLs
show a 22-character, case-sensitive base62 encoding of the same 128 bits (`packages/shared/src/ids.ts`), and every
page and API route accepts either form.

## Command-line interface

`kban` is a CLI for planning and tracking work from a terminal, built mainly for AI agents but
pleasant for humans too. The app serves it itself, so it always matches the server it came from. It is
a single dependency-free file that runs on Node 18+ or Bun.

### Install

```sh
curl -fsSL https://kban.dev/install | sh
```

This installs `kban` to `~/.local/bin` (set `KBAN_INSTALL_DIR` to change it) and checks that it runs
before replacing an existing copy.

kban used to be called kanban. Everything from before the rename keeps working: the installer adds a
`kanban` command that runs `kban`, the CLI reads `.kanban` files and `KANBAN_*` variables, and the server
accepts the `X-Kanban-Key` header. `kban init` replaces a `.kanban` file in the current directory with
`.kban`.

The CLI keeps itself up to date: about once a day, after a command, it asks the server it was installed
from for the latest version (`/kban.version`) and, if there's a newer one, downloads it, checks its
signature against the release key built into the CLI, replaces itself the same way the installer does
and says so on stderr. It refuses a download with a missing or wrong signature, and only updates over
https (or plain http from localhost). Run `kban upgrade` to update right away. Set
`KBAN_NO_UPDATE=1` to turn this off; it's also off when `CI` is set.

### Set up a project

```sh
kban new "Website relaunch"                  # create a project and link this directory
kban init https://kban.dev/p/website-relaunch/<id>   # or link an existing one
```

Both write a `.kban` file in the current directory, and later commands find it by walking up from
wherever you run them (like `.git`). The file holds the project link, which is also the key to edit
the board, so don't commit it to a public repository.

```json
{ "project": "https://kban.dev/p/website-relaunch/<id>", "agent": "claude" }
```

`agent` is optional; it names you on claims and progress notes. `key` holds the key of a protected
project (see below).

### Protected projects

A project link alone can leak, e.g. when it's shared with the wrong person by accident. To guard
against that, protect the project with **keys**: choose **Keys…** in the project menu, or run
`kban keys add`. When a project has at least one key, every read and edit needs the link *and*
a key. People don't choose keys: a key is 16 random letters and digits, and the server keeps only
its hash.

- The first key protects the project. The browser or `.kban` file that created it starts to use it at once.
- **Public access** sets what people *without* a key may do: nothing (the default), or view the project
  without changing it. Set it under "People without a key" in the Keys dialog, or with
  `kban access none|read-only`. Viewers see the board, list, documents and activity, but no editing
  controls, and can enter a key to edit. Over HTTP they can read, and changes get 403 with
  `"code": "read_only"`.
- Create as many keys as you like, and revoke any of them at any time, except the one you are using.
  When a key is revoked, browsers that use it are disconnected and asked for another key.
- Keys never go in URLs, so they can't be shared by accident with a link. Give someone a key
  separately from the link.
- Browsers keep their key in `localStorage`, and ask for one when they open a protected project.
- The CLI reads the key from `--key`, `KBAN_KEY`, or the `key` field in `.kban`.
  `kban init <project-url> --key <key>` saves it there.
- Over HTTP, send an `X-Kban-Key: <key>` header (or `Authorization: Bearer <key>`).

### Typical loop

```sh
kban next                           # highest-priority unclaimed card in "Todo"
kban start 12                       # claim #12 and move it to the top of "In progress"
kban comments 12                    # read its comments, marking people's as read
kban log 12 "Root cause: expired token cache"
kban done 12 "Fixed in a1b2c3d"     # comment with the summary and move it to "Done"
```

`start` refuses a card someone else has claimed (exit code 3), so several agents can share one board
without picking up the same work. `log` and `done` post comments on the card, signed with your name.

### Comments

Every card has a comment thread under its description. People comment in the card dialog; agents with
`kban log` / `kban comment` or the `addComment` op. A comment can be deleted but not edited.

Comments track whether the other side has read them. A person's comment stays unread until an agent reads
it (`kban comments 12`, or the `readComments` op), so agents use unread comments as input from people:
`kban start` and `kban board` mention them, and `kban comments` with no card lists them for every card. An
agent's comment stays unread until someone opens the card in the app, and the card shows a badge until then.

### Commands

Cards are referenced by number (`12` or `#12`). Column and document names match case-insensitively,
and a unique prefix is enough. Any text argument can be `-` to read from stdin.

| Command | What it does |
| --- | --- |
| `kban new <title> [--columns "A,B,C"] [--description TEXT]` | Create a project and link this directory |
| `kban init <project-url> [--key K]` | Link this directory to an existing project, and save its key if it has one |
| `kban url` | Print the project's web address, to share with a human |
| `kban board` | Columns and cards: `#12 title [priority, size] {labels} @assignee` |
| `kban show <card>` | One card, including its description and comments |
| `kban comments [card]` | A card's comments, marking people's as read. With no card, every card's unread comments from people |
| `kban next [--column C]` | Highest-priority unclaimed card in the Todo column (or `C`) |
| `kban add <title> [--column C] [--priority P] [--size S] [--description TEXT\|-]` | Add a card (to the first column by default) |
| `kban start <card> [--force] [--column C]` | Claim a card and move it to the in-progress column |
| `kban log <card> <text\|->` / `kban comment <card> <text\|->` | Post a comment on the card |
| `kban done <card> [summary] [--column C]` | Comment with the summary and move the card to the done column |
| `kban move <card> <column>` | Move a card to the top of another column |
| `kban update <card> [--title T] [--priority P] [--size S] [--assignee NAME] [--labels A,B] [--description TEXT\|-]` | Change fields (`--description` and `--labels` replace what's there) |
| `kban claim <card> [--force]` / `kban release <card>` | Set or clear the assignee without moving the card |
| `kban delete <card> --yes` | Delete a card |
| `kban activity [--limit N]` | Recent changes, oldest first: moves, claims, edits and notes, each marked `user` or `agent` (default 20) |
| `kban docs` | List documents |
| `kban doc <title\|id>` | Print a document's Markdown |
| `kban doc write <title> [file\|-]` | Create or replace a document |
| `kban doc append <title> <text\|->` | Append to a document (creates it if missing) |
| `kban keys` | List the project's keys |
| `kban keys add` | Create a key. The first one protects the project and is saved in `.kban` |
| `kban keys revoke <id\|first characters>` | Revoke a key (not the one you're using) |
| `kban access [none\|read-only]` | Show or set what people without a key can do on a protected project |
| `kban install-skill [--local] [--print]` | Add the `/kban next` skill to Claude Code (see below) |
| `kban upgrade` | Update the CLI to the latest version now |

Priority is `none | low | medium | high`; size is `none | xs | s | m | l | xl`. `next` looks for a
column named like "Todo", "Next" or "Ready" (falling back to the first column), `start` for one named
like "In progress" or "Doing" (falling back to the second), and `done` for one named like "Done" or
"Shipped" (falling back to the last), unless you pass `--column`. New projects start with Backlog,
Todo, In progress and Done.

### Options and environment

| | |
| --- | --- |
| `--json` | Machine-readable output for `board`, `show`, `next`, `docs` and `doc` |
| `--as NAME` / `KBAN_AGENT` | Override the name for claims, comments and activity. The CLI checks `--as`, then `KBAN_AGENT`, the active Claude Code, Codex or Gemini CLI session, then `agent` in `.kban`. Claims and comments fall back to your username. Check with `kban whoami`. |
| `--project REF` / `KBAN_PROJECT` | Project URL or id, overriding `.kban` |
| `--key KEY` / `KBAN_KEY` | Key for a protected project, overriding `.kban` |
| `KBAN_ORIGIN` | Server to use when a project is given as a bare id, or for `kban new` |
| `--no-color` / `--color` | Turn color off or on. By default it's used only when output goes to a terminal, so agents and pipes get plain text. `NO_COLOR` and `FORCE_COLOR` are respected too. |
| `KBAN_NO_UPDATE` | Set to `1` to stop the daily update check |

Exit codes: `0` ok, `1` error, `2` bad usage, `3` card already claimed by someone else.

### Claude Code: `/kban next`

```sh
kban install-skill            # writes ~/.claude/skills/kban/SKILL.md
kban install-skill --local    # or .claude/skills/kban/SKILL.md in this directory
```

This adds a `kban` skill to Claude Code. In a directory linked by `.kban`, run `/kban next` and
Claude works through the Todo column card by card: it claims each card with `kban start`, does the work
and runs the tests, then closes the card with `kban done`. It keeps going until `kban next` finds no
unclaimed cards, and marks cards it can't decide on as blocked instead of guessing. It commits or deploys
only if your repository's instructions or the command say so, e.g. `/kban next commit and deploy each
card`. Any other text, like `/kban what's in progress?`, is treated as a request about the board.
`--print` prints the skill instead of writing it. Re-running the installer updates an installed skill.

### Pointing an agent at a board

Add something like this to a repository's `AGENTS.md` or `CLAUDE.md`. It deliberately leaves out the
project link and points at `.kban` instead: the link is the key to edit the board, so it must not end up
in a public repository. The project menu's **Copy agent instructions** produces a version with the real
link, for pasting into an agent's prompt.

```md
Plan and track your work on the kanban board linked in `.kban`.
Use the `kban` CLI (`kban help`): `kban next`, `kban start <n>`, `kban comments <n>`, `kban log <n> "..."`,
`kban done <n> "..."`. Comments from people on your card are instructions; check them as you work. Add follow-up work with `kban add`. Set KBAN_AGENT to your name.
```

## HTTP API

Agents without a shell can use the API directly. `/llms.txt` explains the app and API, and
`/api/p/<id>/llms.txt` is generated per project: the current board with card numbers, copy-pasteable
`curl` commands, and a working agreement for tracking work on the board.

| Method | Path | |
| --- | --- | --- |
| GET | `/api/p/<id>` | Project as JSON (same shape as an export) |
| GET | `/api/p/<id>/llms.txt` | Instructions and a Markdown snapshot of the board |
| GET | `/api/p/<id>/activity?limit&before` | Activity feed, newest first. Each entry's `user` is `"user"` (made in the browser) or `"agent"` (made through this API) |
| GET | `/api/p/<id>/documents/<docId>` | One document as Markdown with front matter |
| POST | `/api/p/<id>/ops` | `{"ops": [...]}`: batch edits, validated together, broadcast live |
| POST | `/api/p/<id>/import` | Replace the whole project with an export file |
| POST | `/api/p/<id>/media` | Upload an image or video (the body is the file, with its `Content-Type`; up to 100 MB). Returns `{"url", ...}`, served from `/media/<name>` to anyone with the URL |
| GET | `/api/p/<id>/keys` | The project's keys: id, first 4 characters, creation time, and whether it's the key you sent |
| POST | `/api/p/<id>/keys` | Create a key; the response is the only time it's shown |
| DELETE | `/api/p/<id>/keys/<keyId>` | Revoke a key (not the one you're using) |
| GET / PUT | `/api/p/<id>/access` | `{"publicAccess": "none" \| "read"}`: what people without a key may do. Changing it needs a key |

On a protected project every route above needs a key. Without a valid one, the API answers 401 with
`"code": "key_required"` or `"key_invalid"`. Browsers can't set headers on a WebSocket, so the app's
socket sends the key in its first message; the server sends nothing until it gets a valid one.

Card ops accept a card number (`12` or `"#12"`) as the `id`, and `column` names instead of ids.
`claimCard` returns 409 if someone else holds the card, and `appendToCard` / `appendToDocument` add text
without overwriting anyone's edits. `POST /ops` returns the project `url` and each card's `number`.

The app is client-side, so the Worker also makes its pages useful without a browser
(`apps/worker/src/pages.ts`). The home page and project pages include `<link rel="alternate">` tags and a
short, visually hidden note (React replaces it on load) that leads with the CLI install and commands
for that page, including `kban show` / `kban doc` when a card or document is open, then the HTTP
endpoints. Requesting any of them with `Accept: text/markdown` returns the relevant `llms.txt`, or the
document's Markdown on a document page.

## Develop

Clone [rplaurie/kban](https://github.com/rplaurie/kban) and install the dependencies with Bun.

```bash
git clone https://github.com/rplaurie/kban.git
cd kban
bun install
bun run dev        # wrangler dev on http://localhost:8787; rebuilds the frontend and CLI on change
bun test           # reducer, ids/URLs, page markup and CLI tests
bun run typecheck
```

On each push to `main` and each pull request, the [Test workflow](https://github.com/rplaurie/kban/actions/workflows/test.yml)
runs the `test` check on Ubuntu. It checks types and runs all portable tests, including the desktop
tests. On pull requests that affect desktop builds and on manual runs, the `desktop` check runs the
macOS signing and update tests and packages the app on one Blacksmith Mac.

`bun run dev` keeps the real local origin, so you can try the CLI against it:

```bash
curl -fsSL http://localhost:8787/install | KBAN_INSTALL_DIR=/tmp/kban-bin sh
/tmp/kban-bin/kban new "Local test"
```

## Deploy

```bash
bunx wrangler login
bun run deploy
```

Deploys to https://kban.dev as a Workers custom domain (see `routes` in `wrangler.jsonc`). The
`kban.dev` and `infopanel.org` zones must be on the same Cloudflare account. Images and videos dropped
into cards are stored in the R2 bucket `kban-media`; create it once with `bunx wrangler r2 bucket create kban-media`.

### Automatic deploys

GitHub Actions deploys every push to `main` that changes the web app, the Worker, the CLI, `packages/`
or the build and Wrangler config (`.github/workflows/web-deploy.yml`). Changes that touch only the
desktop app don't deploy. The workflow typechecks, runs the web, Worker, CLI and package tests, and
then runs `bun run deploy`. If a check fails, nothing is deployed. To deploy without a push, run
[Deploy web app](https://github.com/rplaurie/kban/actions/workflows/web-deploy.yml) in GitHub Actions.

The workflow needs two repository secrets (Settings → Secrets and variables → Actions):

- `CLOUDFLARE_API_TOKEN`: an API token made from the **Edit Cloudflare Workers** template, with
  access to the account and the `kban.dev` and `infopanel.org` zones.
- `CLOUDFLARE_ACCOUNT_ID`: the account ID shown on the account's Workers & Pages overview.

And one more for signing the CLI:

- `KBAN_CLI_SIGNING_KEY`: the Ed25519 private key (PEM) that signs each build of the CLI. Installed CLIs
  only update to a build signed with the key whose public half is `UPDATE_PUBLIC_KEY` in
  `apps/cli/src/update.ts`. Make a key pair with `bun scripts/cli-signing-key.ts`, put the public key in
  `UPDATE_PUBLIC_KEY` and the private key in this secret. With `UPDATE_PUBLIC_KEY` set, a deploy without
  the secret fails rather than ship a build no installed CLI would accept. Changing the key strands
  installed CLIs on their current version until they're reinstalled with the installer.

### Desktop releases

The [Desktop build workflow](https://github.com/rplaurie/kban/actions/workflows/desktop-build.yml)
runs on every push to `main` that changes the desktop app or `packages/`. Ubuntu checks types, runs the
portable suite and chooses the version. A Blacksmith Mac runs the macOS tests and packages the app.
After signing and verification, Ubuntu publishes a [GitHub release](https://github.com/rplaurie/kban/releases)
tagged `desktop-v<version>` with the dmg, zip, their blockmaps and `latest-mac.yml`. You can also run
the workflow manually from `main` in `rplaurie/kban`.

The version is the next patch after the newest `desktop-v*` tag. Raise `version` in
`apps/desktop/package.json` to start a new minor or major series.

Installed apps built by the workflow check for the newest release when they open, offering to install
it, and every hour after, showing an icon beside Settings when there's one. **Check for Updates…** in
the kban menu checks now. The app downloads the release's zip, checks its SHA-512 (from
`latest-mac.yml`) and its code signature, and swaps itself for it once it quits
(`apps/desktop/src/main/updates.ts`). This works for both the first update from an ad hoc build and
later updates between Developer ID releases.

#### Developer ID and notarization

Pull requests and `bun run package` in `apps/desktop` sign ad hoc and need no Apple account. For releases,
the build job sets Electron's fuses and sends the compiled app to a fresh Mac. Only the signing step
receives Apple's credentials. [The signing script](apps/desktop/scripts/sign-release.sh) imports the
identity into a temporary keychain, writes the API key to a private file and removes both on exit,
including after a failure. Missing credentials or a failed check stop the release.

The script signs the app from the inside out with hardened runtime and secure timestamps. It submits a
temporary zip to Apple and staples the ticket to the app before making either download. It signs,
notarizes and staples the disk image separately. The signing job then tests Electron and node-pty with a
temporary profile. A fresh Mac without the signing keychain [checks both downloads](apps/desktop/scripts/verify-downloads.sh)
for the expected app, team, signatures, runtime, timestamps, tickets and Gatekeeper approval. The Ubuntu
release job generates the blockmaps and update metadata and compares the dmg and zip against the SHA-256
checksums from that Mac before publishing. Only this job can write to the repository.

The credentials are Actions secrets of the `rplaurie` organization, shared by its repositories. This
repository is public, so it can't read a secret that's limited to private ones. To set or replace them:

1. In Keychain Access → My Certificates, export only the **Developer ID Application** identity for
   team `43JD98Y785` with its private key to a password-protected .p12 outside the repository. In App
   Store Connect, get a team API key for notarization. Save the .p8 outside the repository and note
   the key ID and issuer ID.
2. Set the five organization secrets. The .p12 is Base64 encoded and the .p8 is the original key
   text. Enter the .p12 password, key ID and issuer ID at the prompts.

   ```sh
   base64 -i /path/to/DeveloperID.p12 | gh secret set DEVELOPER_ID_P12 --org rplaurie --visibility all
   gh secret set P12_PASSWORD --org rplaurie --visibility all
   gh secret set NOTARY_PRIVATE_KEY --org rplaurie --visibility all < /path/to/AuthKey.p8
   gh secret set NOTARY_KEY_ID --org rplaurie --visibility all
   gh secret set NOTARY_ISSUER --org rplaurie --visibility all
   ```

Keep the originals in secure storage and remove temporary exports. Keep credentials out of logs,
caches and artifacts. Run `bun test ./apps/desktop/test/macos.test.ts` on macOS to test the release
scripts and failure cases without credentials or submissions to Apple.

The app used to live on https://kanban.infopanel.org, which still points at the Worker and forwards
everything to kban.dev (`apps/worker/src/moved.ts`):

- API calls, the installer and the CLI download get a `308` redirect, which keeps the method and body.
  The CLI also reads old URLs in config files as kban.dev, and old installs update to a copy that
  uses kban.dev.
- A browser opening a page first hands the keys it saved on the old host to kban.dev (in a `POST`
  body, never in a URL), because saved keys belong to one origin.
- WebSockets are still served on the old host, so tabs opened before the move keep working.

## How it works

The repository is a Bun workspace. `packages/` holds code shared between apps, and `apps/` holds the
things that run: the web app, the Worker and the CLI. Each package's tests live in its own `test/`
folder, and `bun test` at the root runs them all.

- **`apps/worker/src/index.ts`**: routes `/api/p/<id>/…` to the project's Durable Object, serves `/llms.txt`,
  the CLI (`/kban.js`) and its installer (`/install`), and adds agent hints to `/p/…` pages.
  Everything else is served from static assets with SPA fallback.
- **`apps/worker/src/project-room.ts`**: one Durable Object per project. Stores the project in SQLite
  (metadata in one row, one row per card and per document), relays edits over hibernatable WebSockets,
  and serves the HTTP API. Key hashes live in their own table, outside the document that's synced to
  browsers, and every request is checked against them.
- **`apps/worker/src/stats-room.ts`**: one Durable Object that every project reports its size and daily
  edit and request counts to (by Durable Object id, never by link), at most every five minutes, from an
  alarm. It backs the unlisted, public `/stats` page and `/api/stats`, which is cached for five minutes.
  Projects appear there once they're opened or edited after the registry was deployed. It also keeps
  the running total of uploaded media.
- **`apps/worker/src/media.ts`**: images and videos dropped or pasted into a card or document. The
  project's Durable Object checks the key, then the file streams into R2 under a random name and is
  served from `/media/<name>`, a URL that doesn't name the project.
- **`apps/worker/src/llms.ts`**, **`pages.ts`**, **`cli.ts`**: the `llms.txt` files, page markup for agents,
  and serving the CLI.
- **`packages/shared/src/reducer.ts`**: a pure, deterministic `applyOp(doc, op)` that the server and the
  browser share. Clients apply their edits optimistically, the server orders them, and clients
  rebase any still-pending edits on top of what the server confirms. Ops are idempotent, so
  unacknowledged edits are simply resent after a reconnect.
- **`packages/kban-client`**: the live-sync connection and the HTTP API client, shared by the web
  app, the CLI and the desktop app.
- **`packages/board-ui`**: the board, list, card dialog, documents, activity and stats views. The app
  hosting them supplies navigation and authenticated `fetch` through `PlatformProvider`.
- **`apps/web`**: the home page and project page around `board-ui`, bundled by Bun into `dist/`.
  Recently visited projects and keys are kept in `localStorage`.
- **`apps/desktop`**: the macOS desktop app (Electron) that runs agents on a board's cards. `bun run desktop`
  builds and opens it. The renderer is served from an `app://` scheme and reaches the main process only
  through the typed bridge in `src/ipc/contract.ts`. Its agents run what cards say, so every board in
  the app is protected: a board without keys gets one when it's added (or, for projects added
  earlier, when the app next reaches it), with public access set to read-only. The key is kept in
  the Keychain and the repository's `.kban` file. The supervisor won't start a worker on a board the
  app has no key for, and workers run without secret-looking environment variables.
  Agents run the Claude Code CLI (through the Agent SDK) or the Codex CLI (through `codex app-server`,
  `src/main/agents/codex.ts`), each with its own sign-in; either can be turned off in Settings → Agents.
  The model pickers list both CLIs' models (Codex's as `codex:<id>`, read from Codex itself), and a
  session keeps the CLI it started on. Codex agents get the board's tools as dynamic tools and work in
  Codex's sandbox; Codex doesn't report costs, so spending limits don't count them.
- **`apps/cli`**: the `kban` CLI. `scripts/build-client.ts` bundles it into a single CommonJS file,
  `dist/cli/kban-<version>.js`, and signs it into `kban-<version>.js.sig` beside it when
  `KBAN_CLI_SIGNING_KEY` is set. Installed CLIs update from those two files, served as they are; the
  Worker serves the same script at `/kban.js` with its own origin filled in as the default server.

## Import / export format

```json
{
  "kind": "kanban-project",
  "version": 1,
  "project": {
    "title": "My project",
    "description": "",
    "columns": [
      {
        "name": "Backlog",
        "cards": [{ "title": "First card", "description": "", "priority": "high", "size": "m", "assignee": "" }]
      }
    ],
    "documents": [{ "title": "Notes", "body": "# Markdown here" }]
  }
}
```

`priority` is `none | low | medium | high` and `size` is `none | xs | s | m | l | xl`. Ids, card numbers,
assignees, timestamps and `documents` are optional on import. Card descriptions and document bodies are
Markdown.
