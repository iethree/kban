// Uploading images and videos from the Markdown editor. The app that hosts the board supplies
// the uploader (the web app posts to the project's API; the desktop app goes through its main
// process, which holds the key). Kept apart from the editor so it doesn't pull the editor in.
import { createContext, useContext } from "react";
import type { UploadedMedia } from "@kban/shared/media";

/** Uploads one file to the open project and returns where it's served from. */
export type MediaUploader = (file: File) => Promise<UploadedMedia>;

/** The open project's uploader, or null where files can't be attached. */
export const MediaUploadContext = createContext<MediaUploader | null>(null);

export const useMediaUploader = () => useContext(MediaUploadContext);

/** Reads the server's answer to an upload, throwing its error if it refused. */
export async function readUploadResponse(res: Response): Promise<UploadedMedia> {
  const body = (await res.json().catch(() => null)) as (Partial<UploadedMedia> & { error?: string }) | null;
  if (!res.ok || typeof body?.url !== "string") {
    if (res.status === 413) throw new Error("That file is too large to upload.");
    throw new Error(body?.error ?? `Upload failed (${res.status}).`);
  }
  return body as UploadedMedia;
}
