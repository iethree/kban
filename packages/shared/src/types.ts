import type { ActivityEntry } from "./activity";
import type { ColumnIcon } from "./column-icons";

export const PRIORITIES = ["none", "low", "medium", "high"] as const;
export const SIZES = ["none", "xs", "s", "m", "l", "xl"] as const;

export type Priority = (typeof PRIORITIES)[number];
export type Size = (typeof SIZES)[number];

/** What an agent working on a card is doing. "needs-you" means it is waiting for a person. */
export const RUN_STATES = ["running", "needs-you", "idle", "failed"] as const;
export type RunState = (typeof RUN_STATES)[number];

/**
 * An agent session working on a card, as reported by the app running it. The app re-sends it every
 * couple of minutes while the session lives, so a run not updated for RUN_STALE_MS was left behind
 * by an app that quit or lost its connection.
 */
export interface CardRun {
  state: RunState;
  /** The agent session, meaningful only on the machine that runs it. */
  sessionId: string;
  /** A name for that machine, e.g. "Ryan's MacBook Pro". */
  machine: string;
  /** Who runs the app on that machine. */
  person: string;
  updatedAt: number;
}

export const RUN_STALE_MS = 5 * 60_000;

export const isRunStale = (run: CardRun, now: number) => now - run.updatedAt > RUN_STALE_MS;

/**
 * A comment on a card, from a person ("user") or an agent. Comments can be edited and deleted.
 * `readAt` is when the other side read it: an agent for a person's comment, a person for an
 * agent's. Unread comments are how a person's input reaches an agent and an agent's update
 * reaches a person. Editing a comment makes it unread again, so the other side sees the new text.
 */
export interface Comment {
  id: string;
  /** Who wrote it: a person's or agent's name, or "" when the app doesn't know it. */
  author: string;
  by: "user" | "agent";
  text: string;
  createdAt: number;
  /** When its text last changed; missing on comments never edited. */
  editedAt?: number;
  readAt?: number;
}

export interface Card {
  id: string;
  /** Short per-project number shown as #12; assigned by the server, never reused. */
  number: number;
  title: string;
  description: string;
  priority: Priority;
  size: Size;
  /** Who is working on the card (an agent or person's name); "" when unassigned. */
  assignee: string;
  /**
   * Free-form tags, in the order they were added. Missing on cards made before labels existed.
   * Their colours live on the project (Doc.labelColors).
   */
  labels?: string[];
  /** Set while an agent session is attached to the card; see CardRun. */
  run?: CardRun;
  /** Oldest first. Missing on cards nobody has commented on. */
  comments?: Comment[];
  createdAt: number;
  updatedAt: number;
}

export interface Column {
  id: string;
  name: string;
  cardIds: string[];
  /** Picked by someone; when absent the icon is worked out from the name (see column-icons.ts). */
  icon?: ColumnIcon;
  /** The server's model guess for names no rule matches, valid only while the name is unchanged. */
  guess?: { name: string; icon: ColumnIcon };
}

/** A free-form markdown page attached to a project. */
export interface ProjectDocument {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface Doc {
  initialized: boolean;
  title: string;
  description: string;
  /** Hex colour for the logo and favicon; "" on projects made before colours existed (see colors.ts). */
  color: string;
  columns: Column[];
  cards: Record<string, Card>;
  documentIds: string[];
  documents: Record<string, ProjectDocument>;
  /**
   * Colours picked for labels, by label name (one of LABEL_COLORS). A label nobody has picked a
   * colour for gets one from its name (see labelColor in colors.ts). Missing on older projects.
   */
  labelColors?: Record<string, string>;
  nextCardNumber: number;
  createdAt: number;
  updatedAt: number;
}

export type CardFields = Pick<Card, "title" | "description" | "priority" | "size" | "assignee" | "labels">;
export type DocumentFields = Pick<ProjectDocument, "title" | "body">;

export type Op =
  | { type: "init"; title: string; description: string; color?: string; columns: { id: string; name: string }[] }
  | { type: "updateProject"; title?: string; description?: string; color?: string }
  | { type: "addColumn"; id: string; name: string; index?: number }
  | { type: "renameColumn"; id: string; name: string }
  | { type: "moveColumn"; id: string; index: number }
  | { type: "deleteColumn"; id: string }
  /** null goes back to the automatic icon. */
  | { type: "setColumnIcon"; id: string; icon: ColumnIcon | null }
  /** Sent by the server once the model has guessed; ignored if the column was renamed meanwhile. */
  | { type: "guessColumnIcon"; id: string; name: string; icon: ColumnIcon }
  | { type: "addCard"; columnId: string; index?: number; card: { id: string } & CardFields }
  | { type: "updateCard"; id: string; patch: Partial<CardFields> }
  | { type: "moveCard"; id: string; columnId: string; index: number }
  | { type: "deleteCard"; id: string }
  /** Sets the colour every card shows for a label (one of LABEL_COLORS). */
  | { type: "setLabelColor"; name: string; color: string }
  /** Sets the assignee unless someone else already holds the card (pass force to take it over). */
  | { type: "claimCard"; id: string; assignee: string; force?: boolean }
  /** Reports the agent session working on the card (null when there is none). Doesn't count as an edit. */
  | { type: "setCardRun"; id: string; run: Omit<CardRun, "updatedAt"> | null }
  /** Adds text to the end of the description without touching what's there. */
  | { type: "appendToCard"; id: string; text: string }
  /**
   * Adds a comment. `by` is set by the server for HTTP callers (always "agent"); the browser app
   * sends "user", and the desktop app's agents "agent".
   */
  | { type: "addComment"; id: string; comment: Pick<Comment, "id" | "author" | "by" | "text"> }
  /** Marks every unread comment on the card that `by`'s side didn't write as read. */
  | { type: "readComments"; id: string; by: Comment["by"] }
  /** Replaces a comment's text. It keeps its author; it's marked edited and unread again. */
  | { type: "editComment"; id: string; commentId: string; text: string }
  | { type: "deleteComment"; id: string; commentId: string }
  | { type: "addDocument"; document: { id: string } & DocumentFields }
  | { type: "updateDocument"; id: string; patch: Partial<DocumentFields> }
  | { type: "deleteDocument"; id: string }
  | { type: "appendToDocument"; id: string; text: string };

/** Messages sent from the browser to the project room. */
export type ClientMessage =
  | { t: "op"; opId: string; op: Op }
  /** The first message on a socket: this browser's key for a protected project, or null. */
  | { t: "auth"; key: string | null };

/** Messages sent from the project room to browsers. */
export type ServerMessage =
  /** `readOnly`: this browser has no key, and the project lets people without one only look. */
  | { t: "init"; doc: Doc; version: number; peers: number; readOnly?: boolean }
  | { t: "reset"; doc: Doc; version: number }
  | { t: "op"; opId: string; op: Op; at: number; version: number }
  /**
   * The op was not applied: invalid, a no-op, a repeat, or refused. A refused op carries `error`
   * (to show the person who made it) and `code`, such as "project_full".
   */
  | { t: "ack"; opId: string; error?: string; code?: string }
  | { t: "presence"; peers: number }
  /** New or updated feed entries; an entry whose seq the client already has replaces it. */
  | { t: "activity"; entries: ActivityEntry[] };

export const DEFAULT_COLUMNS = ["Backlog", "Todo", "In progress", "Done"];

export const LIMITS = {
  title: 200,
  name: 80,
  assignee: 60,
  label: 40,
  labelsPerCard: 20,
  labelColors: 500,
  runField: 100,
  description: 20_000,
  comment: 10_000,
  commentsPerCard: 500,
  columns: 50,
  cards: 5_000,
  documents: 500,
  body: 100_000,
  /**
   * The whole project as stored: the project row plus every card and document, as UTF-8 JSON. The
   * server refuses edits that would grow it past this, so it stays small enough to load and send.
   */
  projectBytes: 8 * 1024 * 1024,
};
