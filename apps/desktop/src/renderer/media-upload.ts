import { readUploadResponse, type MediaUploader } from "@kban/board-ui/lib/media";
import { kban } from "./bridge";

/** Uploads files dropped into a project's cards through the main process, which has the project's key. */
export const projectUploader =
  (projectId: string): MediaUploader =>
  async (file) => {
    const data = new Uint8Array(await file.arrayBuffer());
    const { status, body } = await kban.invoke("board:upload", projectId, { name: file.name, type: file.type, data });
    return readUploadResponse(new Response(body, { status, headers: { "Content-Type": "application/json" } }));
  };
