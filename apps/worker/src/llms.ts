import type { Card, Doc, ProjectDocument } from "@kban/shared/types";
import { LIMITS } from "@kban/shared/types";
import { unreadComments } from "@kban/shared/reducer";
import { LABEL_COLORS } from "@kban/shared/colors";
import { toShortId } from "@kban/shared/ids";
import { projectPath } from "@kban/shared/urls";
import { KEEP_BACKUPS } from "./backups";
import { MAX_IMPORT_FILE_BYTES } from "./project-size";

/** The "use the CLI" section, shown before the raw HTTP API in both llms.txt files. */
function cliSection(origin: string, projectUrl?: string, isProtected = false): string {
  return `## Quickest path: the \`kban\` CLI

If you can run shell commands, use the CLI instead of hand-writing HTTP requests. It needs Node 18+ or Bun.

\`\`\`sh
curl -fsSL ${origin}/install | sh
${projectUrl ? `kban init ${projectUrl}${isProtected ? " --key <key>" : ""}` : `kban new "Project title"     # or: kban init <project-url>`}
kban board                     # columns and cards: #12 title [priority, size] {labels} @assignee
kban next                      # the highest-priority unclaimed card in "Todo"
kban start 12                  # claim it and move it to In progress
kban log 12 "Found the cause: …"   # a comment on the card
kban comments 12               # read the card's comments, and mark people's as read
kban done 12 "Fixed in a1b2c3d"
\`\`\`

\`kban init\` writes a \`.kban\` file in the current directory so later commands know the project. Set
\`KBAN_AGENT\` (or pass \`--as NAME\`) so your claims and notes carry your name. Run \`kban help\` for the rest:
adding cards, updating fields, documents (\`kban doc write "Plan" plan.md\`) and \`--json\` output.`;
}

/** Cards listed per column in a project's llms.txt before pointing at the JSON endpoint. */
const MAX_LISTED_CARDS = 150;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** The curl option that sends a protected project's key, taken from $KBAN_KEY. */
const keyOption = (isProtected: boolean) => (isProtected ? ` -H "X-Kban-Key: $KBAN_KEY"` : "");

/** A copy-pasteable curl command posting the given ops, single-quoted for the shell. */
function curlOps(base: string, ops: unknown[], isProtected = false): string {
  const body = JSON.stringify({ ops }).replace(/'/g, `'\\''`);
  return `curl -s -X POST ${base}/ops -H 'Content-Type: application/json'${keyOption(isProtected)} \\\n  -d '${body}'`;
}

function apiReference(base: string): string {
  return `## API

The project URL is the credential. A project can also be **protected with keys**: then every request needs
one, in an \`X-Kban-Key: <key>\` header (or \`Authorization: Bearer <key>\`), and a request without a valid key
gets status 401 with \`"code": "key_required"\` or \`"key_invalid"\`. A protected project can allow
read-only access without a key: then reads work, and changes get 403 with \`"code": "read_only"\`. Keys are 16 letters and digits; ask the
human for one. Send JSON with \`Content-Type: application/json\`.

| Method | Path | What it does |
| --- | --- | --- |
| GET | \`${base}\` | Full project as JSON: columns in order, each with its cards in order, plus documents. |
| GET | \`${base}/llms.txt\` | This project's instructions and a Markdown snapshot of the board. |
| GET | \`${base}/activity?limit=50&before=<seq>\` | Recent changes, newest first: \`{"entries": [...], "more": bool}\`. Each entry has \`seq\`, \`at\` (ms), \`user\` (\`"user"\` for edits made in the browser, \`"agent"\` for edits made through this API) and \`kind\` (\`card.created\`, \`card.moved\`, \`card.edited\`, \`card.claimed\`, \`card.noted\`, \`card.commented\`, \`card.deleted\`, \`column.*\`, \`document.*\`, \`project.*\`). Pass the last \`seq\` as \`before\` for older ones. |
| GET | \`${base}/documents/<documentId>\` | One document as raw Markdown, with its title and timestamps as front matter. |
| POST | \`${base}/ops\` | Apply edits. Body: \`{"ops": [op, ...]}\` (max 100). Applied in order and shown live to anyone viewing the board. |
| POST | \`${base}/media\` | Upload an image or video to show in a card: the body is the file itself, with its \`Content-Type\` (PNG, JPEG, GIF, WebP, AVIF, MP4, WebM or MOV, up to 100 MB) and optionally its name in \`X-Kban-Filename\`. Returns \`{"url", "name", "type", "size"}\`; put \`![name](url)\` in a description. |
| POST | \`${base}/import\` | Replace the **entire** project with an export file (at most ${MAX_IMPORT_FILE_BYTES / (1024 * 1024)} MB). Destructive — only if a human asks. The project as it was is saved as a backup first; the response is \`{"ok": true, "backup": <id>}\`. |
| GET | \`${base}/backups\` | The last ${KEEP_BACKUPS} copies of the project saved before an import or restore replaced it, newest first: \`{"backups": [{"id", "at", "reason", "by", "title", "cards", "documents", "bytes", "url"}]}\`. Older ones are deleted as new ones are saved. |
| GET | \`${base}/backups/<id>\` | One backup as an export file. |
| POST | \`${base}/backups/<id>\` | Restore a backup, replacing the whole project (which is backed up first, so a restore can be undone too). Only if a human asks. |
| GET | \`${base}/keys\` | The project's keys: \`{"keys": [{"id", "hint", "createdAt", "current"}]}\`. \`hint\` is the key's first 4 characters; \`current\` marks the key you sent. |
| POST | \`${base}/keys\` | Create a key. Returns \`{"key", "id", "hint", "createdAt"}\`; the key is never shown again. The first key protects the project, so keep it. Only if a human asks. |
| DELETE | \`${base}/keys/<id>\` | Revoke a key. You can't revoke the key you're using. Only if a human asks. |
| GET | \`${base}/access\` | \`{"protected": bool, "publicAccess": "none" \| "read"}\`: what people without a key may do on a protected project. |
| PUT | \`${base}/access\` | Body \`{"publicAccess": "none" \| "read"}\`. \`read\` lets anyone with the link look but not edit. Needs a key. Only if a human asks. |

\`POST /ops\` validates every op before applying any. On success it returns
\`{"ok": true, "version": n, "url": "<project page>", "results": [{"type", "id", "number", "changed"}]}\`, where \`id\` is the id of
the thing the op touched (including ids generated for new cards, columns and documents) and \`number\` is the
card's #number. Errors return \`{"ok": false, "error": "..."}\` with status 400 (bad op), 404 (project not
created yet) or 409 (card already claimed by someone else).

### Ops

Fields marked optional may be left out.

**Cards** — every card has a short \`number\` (shown as #12). \`priority\`: \`none | low | medium | high\`.
\`size\`: \`none | xs | s | m | l | xl\` (relative effort; \`none\` = not estimated yet). \`assignee\`: who is working on it
(\`""\` = nobody). \`labels\`: free-form tags (a list, or one comma-separated string); \`updateCard\` replaces the whole
list, so send the card's current labels plus or minus yours. Reuse the project's labels where they fit; names match
existing ones ignoring case. Descriptions are Markdown.

\`\`\`json
{"type": "addCard", "column": "Backlog", "card": {"title": "Write tests", "description": "", "priority": "medium", "size": "s"}}
{"type": "claimCard", "id": 12, "assignee": "claude"}
{"type": "addComment", "id": 12, "comment": {"author": "claude", "text": "Tests written, 2 failing"}}
{"type": "readComments", "id": 12}
{"type": "editComment", "id": 12, "commentId": "COMMENT_ID", "text": "Tests written, all passing"}
{"type": "deleteComment", "id": 12, "commentId": "COMMENT_ID"}
{"type": "appendToCard", "id": 12, "text": "Also handle the empty state."}
{"type": "moveCard", "id": 12, "column": "In progress", "index": 0}
{"type": "updateCard", "id": 12, "patch": {"title": "...", "description": "...", "priority": "high", "size": "m", "assignee": "", "labels": ["bug", "ui"]}}
{"type": "setLabelColor", "name": "bug", "color": "#e5484d"}
{"type": "deleteCard", "id": 12}
{"type": "setCardRun", "id": 12, "run": {"state": "running", "sessionId": "...", "machine": "...", "person": "..."}}
\`\`\`

- \`id\` for card ops can be the card's number (\`12\` or \`"#12"\`) or its string id.
- \`column\` matches a column name (case-insensitive); you can pass \`columnId\` instead.
- \`claimCard\` fails with 409 if someone else already holds the card, so two agents can't take the same work.
  Add \`"force": true\` only if a human asked you to take it over.
- **Comments** are the conversation on a card, oldest first, in each card's \`comments\` list:
  \`{"id", "author", "by", "text", "createdAt", "readAt"}\`. \`by\` is \`"user"\` for a person's comment and
  \`"agent"\` for one sent through this API. A person's comment with no \`readAt\` is unread: it's input for
  whoever works on the card. Read it, then send \`readComments\` to mark every person's comment on the card read
  (it doesn't touch the card's \`updatedAt\`). \`addComment\`: \`author\` is your name, \`comment.id\` optional
  (generated). \`editComment\` replaces a comment's text (fix your own; leave other people's alone): the comment gets an
  \`editedAt\` and loses its \`readAt\`, so an edited comment from a person is unread again and needs reading like a new one.
- \`appendToCard\` adds a paragraph to the end of the description without touching the rest, so it can't
  overwrite someone else's edits. A description holds only the task's requirements: use \`appendToCard\` to add a
  requirement, and \`addComment\` for progress notes, questions, answers and outcomes.
- \`addCard\`: \`index\` optional (default: bottom), \`card.id\` optional (generated), other card fields optional.
- \`moveCard\`: \`index\` is the card's final position in the target column (0 = top); omit it to move to the bottom.
- \`setLabelColor\` sets the colour a label shows on every card, one of \`${LABEL_COLORS.join(", ")}\`. New labels get
  one from their name; only change it if a human asks.
- \`setCardRun\` is for apps that run agent sessions (such as the kban desktop app): \`state\` is
  \`running | needs-you | idle | failed\`, and \`"run": null\` clears it. Re-send it every couple of minutes while
  the session lives; a run not updated for 5 minutes is shown as stale. It doesn't appear in the activity feed.
  Agents working from a terminal don't need it.
- \`updateCard\`: \`patch\` may contain any subset of fields. Text fields are **replaced** — read the current
  value first, or use \`appendToCard\`.

**Columns** (a card's status is the column it is in)

\`\`\`json
{"type": "addColumn", "name": "Review", "index": 2}
{"type": "renameColumn", "id": "COLUMN_ID", "name": "QA"}
{"type": "moveColumn", "id": "COLUMN_ID", "index": 0}
{"type": "deleteColumn", "id": "COLUMN_ID"}
{"type": "setColumnIcon", "id": "COLUMN_ID", "icon": "in-review"}
\`\`\`

\`deleteColumn\` also deletes every card in that column. \`setColumnIcon\` picks the column's status icon:
\`backlog | todo | in-progress | in-review | done | cancelled\`, or \`null\` to let the app choose from the name.

**Documents** — a flat list of Markdown pages for plans, specs, notes and decisions.

\`\`\`json
{"type": "addDocument", "document": {"title": "Release plan", "body": "# Release plan\\n..."}}
{"type": "updateDocument", "id": "DOCUMENT_ID", "patch": {"title": "...", "body": "..."}}
{"type": "appendToDocument", "id": "DOCUMENT_ID", "text": "## 2026-10-15\n- decided X"}
{"type": "deleteDocument", "id": "DOCUMENT_ID"}
\`\`\`

**Project**

\`\`\`json
{"type": "updateProject", "title": "...", "description": "...", "color": "#386de6"}
\`\`\`

\`color\` is the project's hex colour, used for its logo and favicon. New projects get a random one.

Limits: titles ${LIMITS.title} chars, card descriptions ${LIMITS.description.toLocaleString("en-US")} chars,
comments ${LIMITS.comment.toLocaleString("en-US")} chars and ${LIMITS.commentsPerCard} per card,
document bodies ${LIMITS.body.toLocaleString("en-US")} chars, ${LIMITS.columns} columns, ${LIMITS.cards.toLocaleString("en-US")} cards,
${LIMITS.documents} documents. Longer text is truncated. A whole project holds at most
${LIMITS.projectBytes / (1024 * 1024)} MB of text; an edit that would make it bigger is refused with HTTP 413 and
\`"code": "project_full"\` (the whole batch is refused, nothing in it is applied). Deleting or shortening cards and
documents makes room.

Too many API requests from one network within a minute are refused with HTTP 429 and \`"code": "rate_limited"\`;
wait the number of seconds in the \`Retry-After\` header, then try again. Send several edits as one batch rather than one call each.`;
}

const WORKING_AGREEMENT = `## Working agreement for agents

Use the board as the shared source of truth for your work. Humans may be watching and editing at the same time.

1. **Read before you write.** Fetch the board at the start of a session and before changing a card, since
   people edit concurrently.
2. **Claim work visibly.** Before you start a card, claim it with your name and move it to the top of the
   in-progress column (e.g. "In progress"); \`kban start 12\` does both. If it's claimed by someone else, pick
   another card. Work on one card at a time unless asked otherwise.
3. **Post progress as comments** on the card (\`kban log 12 "…"\` or \`addComment\`), never by rewriting the
   description. Keep them short and factual: what changed, links, what's next.
   **Check for comments from people** when you start a card and between steps (\`kban comments 12\`, or the
   card's \`comments\` with no \`readAt\`); they're instructions or answers for you. Mark them read once handled.
4. **Finish cleanly.** When a card is done, comment a one-line summary of the outcome and move it to the done
   column (e.g. "Done").
5. **Say when you're blocked.** Leave the card where it is, comment explaining what you need, and raise its
   priority if it's urgent. A person's reply arrives as a comment.
6. **Capture new work.** If you discover follow-up tasks, add cards to the first (backlog) column with a
   priority and size instead of silently expanding scope.
7. **Use documents for longer material** — plans, specs, research, decision logs — and mention the document
   title in related cards.
8. **Be conservative with destructive ops.** Don't delete or rename columns, or delete cards and documents you
   didn't create, unless a human asked. Never call \`/import\` unless asked.
9. **Batch related edits** into one \`POST /ops\` request.`;

export function rootLlmsTxt(origin: string): string {
  return `# kban

> Real-time shared kanban boards. Each project lives at \`${origin}/p/<name>/<id>\`, and anyone with that URL
> can view and edit it — there are no accounts. Projects have ordered columns (statuses), cards, and a flat list
> of Markdown documents. Edits made through the API appear live in everyone's browser.

**If you were given a project URL** like \`${origin}/p/<name>/<id>\`, fetch
\`${origin}/api/p/<id>/llms.txt\` instead of reading this file further. It contains that project's current
board, the ids you need, and ready-to-run commands.

### Project ids

- The **id** is the last segment of the URL: 22 letters and digits, e.g. \`1pv7XjjQP9gM4BRBqypgrb\`. It is
  **case-sensitive** — copy it exactly.
- It is a compact (base62) encoding of a UUID, and every endpoint also accepts the UUID form
  (\`3c5f5d83-d805-4e41-bba5-7a69e0ea588b\`). Both refer to the same project.
- The \`<name>\` segment is a readable slug of the title that changes when the project is renamed. It is
  ignored, so never use it to look a project up. \`${origin}/p/<id>\` also works.

${cliSection(origin)}

## Concepts

- **Project**: title, description, ordered columns, cards, documents.
- **Column**: \`id\`, \`name\`, optional \`icon\` (a status icon someone picked). A card's status is simply the column it's in.
- **Card**: \`id\`, \`title\`, \`description\` (Markdown), \`priority\` (\`none | low | medium | high\`),
  \`size\` (\`none | xs | s | m | l | xl\`, \`none\` = not estimated yet), \`createdAt\`, \`updatedAt\` (ms since epoch).
- **Document**: \`id\`, \`title\`, \`body\` (Markdown).

## Creating a project

Pick a new random UUID (v4) and send an \`init\` op. Column names can be plain strings. The response
includes the project's \`url\`, which uses the short id.

\`\`\`sh
ID=$(uuidgen | tr A-Z a-z)
curl -s -X POST ${origin}/api/p/$ID/ops -H 'Content-Type: application/json' \\
  -d '{"ops":[{"type":"init","title":"My project","description":"","columns":["Backlog","Todo","In progress","Done"]}]}'
\`\`\`

Share that \`url\` with the human so they can watch the board.

${apiReference(`${origin}/api/p/<id>`)}

${WORKING_AGREEMENT}
`;
}

function cardLine(card: Card): string {
  const meta = [
    card.priority !== "none" ? `${card.priority} priority` : null,
    card.size !== "none" ? `size ${card.size.toUpperCase()}` : "no size",
    card.assignee ? `claimed by ${card.assignee}` : null,
    card.labels?.length ? `labels: ${card.labels.join(", ")}` : null,
    card.description ? "has description" : null,
    (() => {
      const unread = unreadComments(card, "agent").length;
      return unread ? `${unread} unread comment${unread === 1 ? "" : "s"} from people` : null;
    })(),
  ]
    .filter(Boolean)
    .join(", ");
  return `- **#${card.number}** ${oneLine(card.title) || "(untitled)"} _(${meta})_`;
}

/** `readOnlyGuest`: the reader has no key and the project lets them look but not edit. */
export function projectLlmsTxt(doc: Doc, origin: string, projectId: string, isProtected = false, readOnlyGuest = false): string {
  const shortId = toShortId(projectId);
  const base = `${origin}/api/p/${shortId}`;
  const pageUrl = doc.initialized ? `${origin}${projectPath(projectId, doc.title)}` : `${origin}/p/${shortId}`;

  if (!doc.initialized) {
    return `# New kanban project

> This project id hasn't been set up yet. Create it with an \`init\` op, then share ${pageUrl} with the human.

\`\`\`sh
curl -s -X POST ${base}/ops -H 'Content-Type: application/json' \\
  -d '{"ops":[{"type":"init","title":"My project","description":"","columns":["Backlog","Todo","In progress","Done"]}]}'
\`\`\`

${apiReference(base)}

${WORKING_AGREEMENT}
`;
  }

  const board = doc.columns
    .map((col) => {
      const cards = col.cardIds.map((id) => doc.cards[id]).filter((c): c is Card => !!c);
      const listed = cards.slice(0, MAX_LISTED_CARDS).map(cardLine);
      if (cards.length > MAX_LISTED_CARDS) {
        listed.push(`- …and ${cards.length - MAX_LISTED_CARDS} more. GET \`${base}\` for the full list.`);
      }
      return `### ${oneLine(col.name) || "(untitled)"} — column \`${col.id}\`, ${cards.length} card${cards.length === 1 ? "" : "s"}\n\n${listed.join("\n") || "_(empty)_"}`;
    })
    .join("\n\n");

  const documents = doc.documentIds
    .map((id) => doc.documents[id])
    .filter((d) => !!d)
    .map((d) => `- \`${d.id}\` ${oneLine(d.title) || "(untitled)"} _(${d.body.length.toLocaleString("en-US")} chars)_`)
    .join("\n");

  const [first, ...rest] = doc.columns;
  const exampleCard = first?.cardIds.map((id) => doc.cards[id]).find(Boolean);
  const middle = rest.length > 1 ? rest[0] : rest[0] ?? first;

  return `# ${oneLine(doc.title) || "Untitled project"}

> kban project at ${pageUrl}. ${
    readOnlyGuest
      ? "It is protected, and you have no key, so you can read it but not change it. To edit, ask the human for a key and send it with every request (`--key` or `KBAN_KEY` for the CLI; the `X-Kban-Key` header over HTTP; the commands below read it from `$KBAN_KEY`)."
      : isProtected
        ? "It is protected: send your key with every request (`--key` or `KBAN_KEY` for the CLI; the `X-Kban-Key` header over HTTP; the commands below read it from `$KBAN_KEY`)."
        : "Anyone with that link can view and edit."
  } Humans may be watching live.${
    doc.description ? `\n>\n> ${doc.description.trim().split("\n").join("\n> ")}` : ""
  }

This file is a snapshot taken ${new Date().toISOString()}. Re-fetch \`${base}/llms.txt\` (or GET \`${base}\` for
full JSON including card descriptions and document bodies) before making decisions.

${cliSection(origin, pageUrl, isProtected)}

## Board

Columns are listed left to right; cards top to bottom (top = highest in the column's order).

${board}

## Documents

${documents || "_(none yet)_"}

Card descriptions are in the JSON (\`curl -s${keyOption(isProtected)} ${base}\`, look the card up by id). Fetch a document's Markdown with
\`curl -s${keyOption(isProtected)} ${base}/documents/<documentId>\`.

## Quick start

\`\`\`sh
# Read everything
curl -s${keyOption(isProtected)} ${base}

# Add a card${first ? ` to "${oneLine(first.name)}"` : ""}
${curlOps(base, [{ type: "addCard", column: first?.name ?? "Backlog", card: { title: "New task", priority: "medium", size: "s" } }], isProtected)}
${
  exampleCard && middle
    ? `
# Start a card: move it to the top of "${oneLine(middle.name)}"
${curlOps(base, [{ type: "moveCard", id: exampleCard.id, column: middle.name, index: 0 }], isProtected)}
`
    : ""
}
# Write a document
${curlOps(base, [{ type: "addDocument", document: { title: "Notes", body: "# Notes\n" } }], isProtected)}
\`\`\`

${apiReference(base)}

${WORKING_AGREEMENT}
`;
}

/** A single document as Markdown with YAML front matter, for `GET /api/p/<id>/documents/<docId>`. */
export function documentMarkdown(d: ProjectDocument): string {
  return `---
id: ${d.id}
title: ${JSON.stringify(d.title)}
created: ${new Date(d.createdAt).toISOString()}
updated: ${new Date(d.updatedAt).toISOString()}
---

${d.body}
`;
}
