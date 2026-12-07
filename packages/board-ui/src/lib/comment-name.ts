import { createContext, useContext, useState } from "react";

/**
 * The name a person signs comments with. It's a display name the commenter types, not an identity:
 * nothing checks it, so it must never decide who may do what.
 *
 * The web app keeps it in this browser's localStorage. An app that keeps it elsewhere, like the
 * desktop app's settings, provides it with `CommentNameContext`.
 */
export interface CommentName {
  name: string;
  setName(name: string): void;
}

export const CommentNameContext = createContext<CommentName | null>(null);

export const COMMENT_NAME_KEY = "kban:comment-name";

export function storedCommentName(): string {
  try {
    return globalThis.localStorage?.getItem(COMMENT_NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

export function storeCommentName(name: string) {
  try {
    globalThis.localStorage?.setItem(COMMENT_NAME_KEY, name);
  } catch {}
}

/** The host app's comment name if it provides one, otherwise this browser's. */
export function useCommentName(): CommentName {
  const provided = useContext(CommentNameContext);
  const [local, setLocal] = useState(storedCommentName);
  if (provided) return provided;
  return {
    name: local,
    setName(name) {
      setLocal(name);
      storeCommentName(name);
    },
  };
}
