import type { ColumnIcon } from "./column-icons";
import type { Card, CardFields, Column, Comment, Doc, DocumentFields, Op, Priority, Size, ProjectDocument } from "./types";
import { isColor, isLabelColor } from "./colors";
import { isColumnIcon } from "./column-icons";
import { normalizeDoc } from "./reducer";
import { LIMITS, PRIORITIES, RUN_STATES, SIZES, type RunState } from "./types";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
const id = (v: unknown): string | undefined =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const priority = (v: unknown): Priority | undefined =>
  PRIORITIES.includes(v as Priority) ? (v as Priority) : undefined;
const size = (v: unknown): Size | undefined => (SIZES.includes(v as Size) ? (v as Size) : undefined);

/**
 * A card's labels from untrusted input: trimmed, blanks dropped, one of each (ignoring case, the
 * first spelling wins), at most LIMITS.labelsPerCard. A comma-separated string is accepted too.
 */
export function cleanLabels(v: unknown): string[] | undefined {
  const list = typeof v === "string" ? v.split(",") : Array.isArray(v) ? v : undefined;
  if (!list) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") return undefined;
    const name = item.trim().replace(/\s+/g, " ").slice(0, LIMITS.label).trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
    if (out.length >= LIMITS.labelsPerCard) break;
  }
  return out;
}

const commentBy = (v: unknown): Comment["by"] | undefined => (v === "user" || v === "agent" ? v : undefined);

/** A card's comments from an import file; anything malformed is dropped rather than failing the import. */
function cleanComments(v: unknown, now: number): Comment[] {
  if (!Array.isArray(v)) return [];
  const out: Comment[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (out.length >= LIMITS.commentsPerCard) break;
    if (!isObj(raw)) continue;
    const text = str(raw.text, LIMITS.comment);
    if (!text?.trim()) continue;
    let commentId = id(raw.id) ?? newId();
    if (seen.has(commentId)) commentId = newId();
    seen.add(commentId);
    const readAt = num(raw.readAt);
    const editedAt = num(raw.editedAt);
    out.push({
      id: commentId,
      author: str(raw.author, LIMITS.assignee)?.trim() ?? "",
      by: commentBy(raw.by) ?? "user",
      text,
      createdAt: num(raw.createdAt) ?? now,
      ...(editedAt === undefined ? {} : { editedAt }),
      ...(readAt === undefined ? {} : { readAt }),
    });
  }
  return out;
}

export function newId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

function cardPatch(raw: unknown): Partial<CardFields> | null {
  if (!isObj(raw)) return null;
  const patch: Partial<CardFields> = {};
  if ("title" in raw) {
    const v = str(raw.title, LIMITS.title);
    if (v === undefined) return null;
    patch.title = v;
  }
  if ("description" in raw) {
    const v = str(raw.description, LIMITS.description);
    if (v === undefined) return null;
    patch.description = v;
  }
  if ("priority" in raw) {
    const v = priority(raw.priority);
    if (!v) return null;
    patch.priority = v;
  }
  if ("size" in raw) {
    const v = size(raw.size);
    if (!v) return null;
    patch.size = v;
  }
  if ("assignee" in raw) {
    const v = str(raw.assignee, LIMITS.assignee);
    if (v === undefined) return null;
    patch.assignee = v.trim();
  }
  if ("labels" in raw) {
    const v = cleanLabels(raw.labels);
    if (v === undefined) return null;
    patch.labels = v;
  }
  return patch;
}

function documentPatch(raw: unknown): Partial<DocumentFields> | null {
  if (!isObj(raw)) return null;
  const patch: Partial<DocumentFields> = {};
  if ("title" in raw) {
    const v = str(raw.title, LIMITS.title);
    if (v === undefined) return null;
    patch.title = v;
  }
  if ("body" in raw) {
    const v = str(raw.body, LIMITS.body);
    if (v === undefined) return null;
    patch.body = v;
  }
  return patch;
}

/** Validates and normalizes an untrusted op from a client. Returns null if invalid. */
export function sanitizeOp(raw: unknown): Op | null {
  if (!isObj(raw)) return null;
  switch (raw.type) {
    case "init": {
      const title = str(raw.title, LIMITS.title);
      const description = str(raw.description, LIMITS.description) ?? "";
      if (title === undefined || !Array.isArray(raw.columns)) return null;
      const columns: { id: string; name: string }[] = [];
      for (const c of raw.columns.slice(0, LIMITS.columns)) {
        if (!isObj(c)) return null;
        const cid = id(c.id);
        const name = str(c.name, LIMITS.name);
        if (!cid || name === undefined) return null;
        if (columns.some((x) => x.id === cid)) continue;
        columns.push({ id: cid, name });
      }
      const op: Op = { type: "init", title, description, columns };
      if (isColor(raw.color)) op.color = raw.color.toLowerCase();
      return op;
    }
    case "updateProject": {
      const op: Op = { type: "updateProject" };
      if (raw.title !== undefined) {
        op.title = str(raw.title, LIMITS.title);
        if (op.title === undefined) return null;
      }
      if (raw.description !== undefined) {
        op.description = str(raw.description, LIMITS.description);
        if (op.description === undefined) return null;
      }
      if (raw.color !== undefined) {
        if (!isColor(raw.color)) return null;
        op.color = raw.color.toLowerCase();
      }
      return op;
    }
    case "addColumn": {
      const cid = id(raw.id);
      const name = str(raw.name, LIMITS.name);
      if (!cid || name === undefined) return null;
      return { type: "addColumn", id: cid, name, index: num(raw.index) };
    }
    case "renameColumn": {
      const cid = id(raw.id);
      const name = str(raw.name, LIMITS.name);
      if (!cid || name === undefined) return null;
      return { type: "renameColumn", id: cid, name };
    }
    case "moveColumn": {
      const cid = id(raw.id);
      const index = num(raw.index);
      if (!cid || index === undefined) return null;
      return { type: "moveColumn", id: cid, index };
    }
    case "deleteColumn": {
      const cid = id(raw.id);
      return cid ? { type: "deleteColumn", id: cid } : null;
    }
    case "setColumnIcon": {
      const cid = id(raw.id);
      const icon = raw.icon === null || raw.icon === "auto" ? null : isColumnIcon(raw.icon) ? raw.icon : undefined;
      if (!cid || icon === undefined) return null;
      return { type: "setColumnIcon", id: cid, icon };
    }
    case "guessColumnIcon": {
      const cid = id(raw.id);
      const name = str(raw.name, LIMITS.name);
      if (!cid || name === undefined || !isColumnIcon(raw.icon)) return null;
      return { type: "guessColumnIcon", id: cid, name, icon: raw.icon };
    }
    case "addCard": {
      const columnId = id(raw.columnId);
      if (!columnId || !isObj(raw.card)) return null;
      const cardId = id(raw.card.id);
      const patch = cardPatch(raw.card);
      if (!cardId || !patch) return null;
      return {
        type: "addCard",
        columnId,
        index: num(raw.index),
        card: {
          id: cardId,
          title: patch.title ?? "",
          description: patch.description ?? "",
          priority: patch.priority ?? "none",
          size: patch.size ?? "none",
          assignee: patch.assignee ?? "",
          ...(patch.labels?.length ? { labels: patch.labels } : {}),
        },
      };
    }
    case "setLabelColor": {
      const name = cleanLabels([raw.name])?.[0];
      if (!name || !isLabelColor(raw.color)) return null;
      return { type: "setLabelColor", name, color: raw.color.toLowerCase() };
    }
    case "claimCard": {
      const cardId = id(raw.id);
      const assignee = str(raw.assignee, LIMITS.assignee)?.trim();
      if (!cardId || !assignee) return null;
      return { type: "claimCard", id: cardId, assignee, force: raw.force === true };
    }
    case "setCardRun": {
      const cardId = id(raw.id);
      if (!cardId) return null;
      if (raw.run === null) return { type: "setCardRun", id: cardId, run: null };
      if (!isObj(raw.run) || !RUN_STATES.includes(raw.run.state as RunState)) return null;
      const field = (v: unknown) => str(v, LIMITS.runField)?.trim() ?? "";
      return {
        type: "setCardRun",
        id: cardId,
        run: {
          state: raw.run.state as RunState,
          sessionId: field(raw.run.sessionId),
          machine: field(raw.run.machine),
          person: field(raw.run.person),
        },
      };
    }
    case "appendToCard":
    case "appendToDocument": {
      const targetId = id(raw.id);
      const text = str(raw.text, LIMITS.body);
      if (!targetId || text === undefined) return null;
      return { type: raw.type, id: targetId, text };
    }
    case "addComment": {
      const cardId = id(raw.id);
      if (!cardId || !isObj(raw.comment)) return null;
      const commentId = id(raw.comment.id);
      const text = str(raw.comment.text, LIMITS.comment);
      if (!commentId || !text?.trim()) return null;
      const author = str(raw.comment.author, LIMITS.assignee)?.trim() ?? "";
      return { type: "addComment", id: cardId, comment: { id: commentId, author, by: commentBy(raw.comment.by) ?? "user", text } };
    }
    case "readComments": {
      const cardId = id(raw.id);
      if (!cardId) return null;
      return { type: "readComments", id: cardId, by: commentBy(raw.by) ?? "user" };
    }
    case "editComment": {
      const cardId = id(raw.id);
      const commentId = id(raw.commentId);
      const text = str(raw.text, LIMITS.comment);
      return cardId && commentId && text?.trim() ? { type: "editComment", id: cardId, commentId, text } : null;
    }
    case "deleteComment": {
      const cardId = id(raw.id);
      const commentId = id(raw.commentId);
      return cardId && commentId ? { type: "deleteComment", id: cardId, commentId } : null;
    }
    case "updateCard": {
      const cardId = id(raw.id);
      const patch = cardPatch(raw.patch);
      if (!cardId || !patch) return null;
      return { type: "updateCard", id: cardId, patch };
    }
    case "moveCard": {
      const cardId = id(raw.id);
      const columnId = id(raw.columnId);
      // Omitting the index moves the card to the bottom of the column.
      const index = num(raw.index) ?? LIMITS.cards;
      if (!cardId || !columnId) return null;
      return { type: "moveCard", id: cardId, columnId, index };
    }
    case "deleteCard": {
      const cardId = id(raw.id);
      return cardId ? { type: "deleteCard", id: cardId } : null;
    }
    case "addDocument": {
      if (!isObj(raw.document)) return null;
      const docId = id(raw.document.id);
      const patch = documentPatch(raw.document);
      if (!docId || !patch) return null;
      return { type: "addDocument", document: { id: docId, title: patch.title ?? "", body: patch.body ?? "" } };
    }
    case "updateDocument": {
      const docId = id(raw.id);
      const patch = documentPatch(raw.patch);
      if (!docId || !patch) return null;
      return { type: "updateDocument", id: docId, patch };
    }
    case "deleteDocument": {
      const docId = id(raw.id);
      return docId ? { type: "deleteDocument", id: docId } : null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Export / import

export const EXPORT_KIND = "kanban-project";

export interface ExportedProject {
  kind: typeof EXPORT_KIND;
  version: 1;
  exportedAt: string;
  project: {
    title: string;
    description: string;
    color?: string;
    labelColors?: Record<string, string>;
    createdAt: number;
    updatedAt: number;
    nextCardNumber: number;
    columns: {
      id: string;
      name: string;
      icon?: ColumnIcon;
      cards: Card[];
    }[];
    documents: ProjectDocument[];
  };
}

export function exportDoc(doc: Doc): ExportedProject {
  return {
    kind: EXPORT_KIND,
    version: 1,
    exportedAt: new Date().toISOString(),
    project: {
      title: doc.title,
      description: doc.description,
      ...(doc.color ? { color: doc.color } : {}),
      ...(doc.labelColors && Object.keys(doc.labelColors).length ? { labelColors: doc.labelColors } : {}),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      nextCardNumber: doc.nextCardNumber,
      columns: doc.columns.map((c) => ({
        id: c.id,
        name: c.name,
        ...(c.icon ? { icon: c.icon } : {}),
        cards: c.cardIds.map((cid) => doc.cards[cid]).filter((c): c is Card => !!c),
      })),
      documents: doc.documentIds.map((id) => doc.documents[id]).filter((d): d is ProjectDocument => !!d),
    },
  };
}

/**
 * Converts an exported JSON file back into a document. Lenient about missing
 * optional fields (ids, timestamps, priority, size) so hand-written files work,
 * but throws a readable error if the overall shape is wrong.
 */
export function importDoc(raw: unknown, now = Date.now()): Doc {
  if (!isObj(raw)) throw new Error("File is not a JSON object.");
  const project = isObj(raw.project) ? raw.project : raw;
  if (!Array.isArray(project.columns)) throw new Error("Missing a `columns` array.");
  if (project.columns.length > LIMITS.columns) throw new Error(`Too many columns (max ${LIMITS.columns}).`);

  const doc: Doc = {
    initialized: true,
    title: str(project.title, LIMITS.title) ?? "Imported project",
    description: str(project.description, LIMITS.description) ?? "",
    color: isColor(project.color) ? project.color.toLowerCase() : "",
    columns: [],
    cards: {},
    documentIds: [],
    documents: {},
    nextCardNumber: num(project.nextCardNumber) ?? 1,
    createdAt: num(project.createdAt) ?? now,
    updatedAt: now,
  };

  const seenColumns = new Set<string>();
  let cardCount = 0;
  for (const rawCol of project.columns) {
    if (!isObj(rawCol)) throw new Error("Each column must be an object.");
    let colId = id(rawCol.id) ?? newId();
    if (seenColumns.has(colId)) colId = newId();
    seenColumns.add(colId);

    const cardIds: string[] = [];
    const rawCards = Array.isArray(rawCol.cards) ? rawCol.cards : [];
    for (const rawCard of rawCards) {
      if (!isObj(rawCard)) throw new Error("Each card must be an object.");
      if (++cardCount > LIMITS.cards) throw new Error(`Too many cards (max ${LIMITS.cards}).`);
      let cardId = id(rawCard.id) ?? newId();
      if (doc.cards[cardId]) cardId = newId();
      doc.cards[cardId] = {
        id: cardId,
        title: str(rawCard.title, LIMITS.title) ?? "",
        description: str(rawCard.description, LIMITS.description) ?? "",
        priority: priority(rawCard.priority) ?? "none",
        size: size(rawCard.size) ?? "none",
        // Kept when valid and unique; normalizeDoc renumbers anything else.
        number: num(rawCard.number) ?? 0,
        assignee: str(rawCard.assignee, LIMITS.assignee)?.trim() ?? "",
        ...(() => {
          const labels = cleanLabels(rawCard.labels);
          return labels?.length ? { labels } : {};
        })(),
        ...(() => {
          const comments = cleanComments(rawCard.comments, now);
          return comments.length ? { comments } : {};
        })(),
        createdAt: num(rawCard.createdAt) ?? now,
        updatedAt: num(rawCard.updatedAt) ?? now,
      };
      cardIds.push(cardId);
    }
    const column: Column = { id: colId, name: str(rawCol.name, LIMITS.name) ?? "Untitled", cardIds };
    if (isColumnIcon(rawCol.icon)) column.icon = rawCol.icon;
    doc.columns.push(column);
  }

  // Documents are optional so older exports still import.
  const rawDocs = Array.isArray(project.documents) ? project.documents : [];
  if (rawDocs.length > LIMITS.documents) throw new Error(`Too many documents (max ${LIMITS.documents}).`);
  for (const rawDoc of rawDocs) {
    if (!isObj(rawDoc)) throw new Error("Each document must be an object.");
    let docId = id(rawDoc.id) ?? newId();
    if (doc.documents[docId]) docId = newId();
    doc.documents[docId] = {
      id: docId,
      title: str(rawDoc.title, LIMITS.title) ?? "",
      body: str(rawDoc.body, LIMITS.body) ?? "",
      createdAt: num(rawDoc.createdAt) ?? now,
      updatedAt: num(rawDoc.updatedAt) ?? now,
    };
    doc.documentIds.push(docId);
  }

  if (isObj(project.labelColors)) {
    const colors: Record<string, string> = {};
    for (const [rawName, color] of Object.entries(project.labelColors).slice(0, LIMITS.labelColors)) {
      const name = cleanLabels([rawName])?.[0];
      if (name && isLabelColor(color)) colors[name] = color.toLowerCase();
    }
    if (Object.keys(colors).length) doc.labelColors = colors;
  }
  return normalizeDoc(doc);
}
