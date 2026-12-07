import { useEffect, useMemo, useState } from "react";
import { storedCommentName, type CommentName } from "@kban/board-ui/lib/comment-name";
import { kban } from "./bridge";

/**
 * The name the user signs comments with, kept in the app's settings so it's the same in every
 * project and window. Null until it's loaded, so the board falls back to the name it saved itself.
 * A name the board saved before the app kept one is moved into the settings the first time.
 */
export function useDesktopCommentName(): CommentName | null {
  const [name, setLocal] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const { app } = await kban.invoke("settings:get");
      if (!live) return;
      const legacy = storedCommentName().trim();
      if (!app.userName && legacy) setLocal(await kban.invoke("settings:setUserName", legacy));
      else setLocal(app.userName);
    };
    void load();
    const off = kban.on("settings:changed", () => void load());
    return () => {
      live = false;
      off();
    };
  }, []);

  return useMemo(
    () =>
      name === null
        ? null
        : {
            name,
            setName: (next: string) => {
              setLocal(next.trim());
              void kban.invoke("settings:setUserName", next).then(setLocal);
            },
          },
    [name],
  );
}
