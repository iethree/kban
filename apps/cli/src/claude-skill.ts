/** The Claude Code skill that `kban install-skill` writes, so `/kban next` works the board's Todo column. */
export function claudeSkill(origin: string): string {
  return `---
name: kban
description: Work through the kanban board linked in this repository's .kban (or .kanban) file. Use when the user runs /kban next, or asks you to work through, pick up or check the cards on their kanban board.
argument-hint: "next [instructions, e.g. deploy each card]"
---

# kban board

The work in this repository is tracked on a shared kanban board. The \`kban\` CLI finds the board through the
nearest \`.kban\` file (or \`.kanban\`, its older name), which it looks for in the current directory and then in each parent directory.
People can watch and edit the board while you work.

Arguments: $ARGUMENTS

## Before you start

1. Run \`kban url\`. If it says that no project is linked, stop. Tell the user to run
   \`kban init <project-url>\`.
2. If the \`kban\` command is not found, stop. Tell the user to install it with
   \`curl -fsSL ${origin}/install | sh\`.
3. Run \`kban whoami\` to check the detected agent. If detection missed your session, pass \`--as NAME\`
   with your own name on writes. Respect explicit identity overrides and leave the shared config alone.
4. That file can contain the board's key, so it must not be committed. If it is in a git repository, run
   \`git check-ignore <path to the file>\`. If the command prints nothing, add the file's name (\`.kban\` or
   \`.kanban\`) to the \`.gitignore\` file in the same directory. If git already tracks the file, also run
   \`git rm --cached <path to the file>\`, and tell the user that its key is in the git history.

## \`next\`: work through the Todo column

### Decide whether to use parallel subagents

Before you start the first card, run \`kban board\` and look at the unclaimed cards in the Todo column.
If you can start subagents, decide which cards they can do at the same time:

- Do cards in parallel only when they are independent: they change different files and no card needs
  another card's changes.
- Do cards one after the other when they change the same files, when one card depends on another, or when
  a card needs input from the user.

Give each parallel card to one subagent. Give the subagent the card's number and the steps below. The
subagent claims its card with \`kban start <number>\` (if the command exits with code 3, it stops), does
steps 3 to 7 for that card only, and then tells you the result. Its commit contains only its card's changes.

You coordinate. Make sure that two subagents never edit the same files, and do not edit those files
yourself while the subagents work. When the subagents finish, integrate their changes and run the tests
and the type checks on the result. Then go back to step 1 for the remaining cards. If you cannot start
subagents, or no cards are independent, do the steps below yourself, one card at a time.

### Steps for each card

Do these steps for each card. Do not stop after the first card.

1. Run \`kban next --json\`. It gives the highest-priority unclaimed card in the Todo column (a column named
   like "Todo", "Next" or "Ready", or else the first column). If the result is \`null\`, the column has no more
   work: go to "When you finish".
2. Run \`kban start <number>\` to claim the card and move it to the in-progress column. If the command exits
   with code 3, someone else claimed the card first: go back to step 1.
3. Read the card's title and description. They are the specification. Run \`kban comments <number>\` to read
   its comments: comments from people are instructions or answers, and they override the description.
   Read the code that the card is about.
4. If the card is unclear, or it needs a decision that only the user can make, run
   \`kban log <number> "**Blocked:** <your question>"\`, which posts a comment. Leave the card where it is and
   go back to step 1. The user answers with a comment on the card.
5. Do the work. Post notable progress with \`kban log <number> "<text>"\`. Before you commit, run
   \`kban comments <number>\` again for new comments from people. Obey the repository's instructions (for
   example CLAUDE.md or AGENTS.md) and match its conventions. Add or update tests, then run the tests and the type checks.
6. Make one commit for the card, before you start the next card. Put all of the card's changes, and no
   changes for other cards, in that commit. Do not combine cards in one commit, and do not split a card into
   several commits. If the arguments above or the repository's instructions tell you not to commit, do not.
   Push or deploy only if the arguments above or the repository's instructions tell you to.
7. When the work is complete and verified, run \`kban done <number> "<one line: what changed>"\`. In that
   line, give the commit hash, or say that the change is not committed. If you cannot finish the card, run
   \`kban log <number> "<what is done and what remains>"\` and leave the card in progress.
8. Go back to step 1. People can add cards while you work, so always run \`kban next\` again.

## When you finish

Give the user a short report. For each card, give its number, its title and the result. Identify each
card that is blocked, not finished or not committed.

## Other arguments

If the arguments do not start with \`next\`, they are a request about the board, for example
\`/kban add a card for the login bug\` or \`/kban what is in progress?\`. Use the CLI to do the request.
Run \`kban help\` to see all the commands.
`;
}
