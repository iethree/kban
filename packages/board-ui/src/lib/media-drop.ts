// Dropping or pasting images and videos into the Markdown editor, as on GitHub: each file is
// uploaded and replaced by Markdown that shows it. While it uploads, a note marks the spot; the
// note isn't part of the text, so nothing is saved until the file is in place.
import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { mediaMarkdown, mediaProblem } from "@kban/shared/media";
import type { MediaUploader } from "./media";

export interface MediaDropOptions {
  /** The uploader to use now, or null when files can't be attached. */
  uploader: () => MediaUploader | null;
  /** Says why a file wasn't attached. */
  onError: (message: string) => void;
}

type Action = { add: { id: object; pos: number; name: string } } | { remove: object };

const uploads = new PluginKey<DecorationSet>("mediaUploads");

export const MediaDrop = Extension.create<MediaDropOptions>({
  name: "mediaDrop",

  addOptions: () => ({ uploader: () => null, onError: () => {} }),

  addProseMirrorPlugins() {
    const editor = this.editor;
    const options = this.options;
    return [
      new Plugin({
        key: uploads,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set) {
            set = set.map(tr.mapping, tr.doc);
            const action = tr.getMeta(uploads) as Action | undefined;
            if (action && "add" in action) {
              const { id, pos, name } = action.add;
              const widget = () => {
                const el = document.createElement("span");
                el.className = "md-uploading";
                el.textContent = `Uploading ${name}…`;
                return el;
              };
              set = set.add(tr.doc, [Decoration.widget(pos, widget, { id, side: -1 })]);
            } else if (action) {
              set = set.remove(set.find(undefined, undefined, (spec) => spec.id === action.remove));
            }
            return set;
          },
        },
        props: {
          decorations: (state) => uploads.getState(state),
          handlePaste(view, event) {
            const data = event.clipboardData;
            // Copying from an office app or a web page can put a picture of the text next to the
            // text itself: paste the text.
            if (!data?.files.length || data.getData("text/plain")) return false;
            return uploadFiles(editor, [...data.files], view.state.selection.from, options);
          },
          handleDrop(view, event, _slice, moved) {
            const files = event.dataTransfer?.files;
            if (moved || !files?.length) return false;
            const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.from;
            event.preventDefault();
            return uploadFiles(editor, [...files], pos, options);
          },
        },
      }),
    ];
  },
});

/**
 * Uploads each file and inserts it at `pos`. Returns false (so the editor handles the event as
 * usual) when files can't be attached here.
 */
export function uploadFiles(editor: Editor, files: File[], pos: number, options: MediaDropOptions): boolean {
  const upload = options.uploader();
  if (!upload || !editor.isEditable) return false;
  for (const file of files) {
    const problem = mediaProblem(file);
    if (problem) {
      options.onError(problem);
      continue;
    }
    const id = {};
    editor.view.dispatch(editor.state.tr.setMeta(uploads, { add: { id, pos, name: file.name || "file" } } satisfies Action));
    upload(file).then(
      (media) => place(editor, id, mediaMarkdown(media)),
      (err: unknown) => {
        place(editor, id, null);
        options.onError(`Couldn't upload ${file.name || "the file"}: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }
  return true;
}

/** Replaces an upload's note with its Markdown, or just removes the note. */
function place(editor: Editor, id: object, markdown: string | null) {
  // The field was closed while the file uploaded: there's nowhere to put it.
  if (editor.isDestroyed) return;
  const found = uploads.getState(editor.state)?.find(undefined, undefined, (spec) => spec.id === id)[0];
  editor.view.dispatch(editor.state.tr.setMeta(uploads, { remove: id } satisfies Action));
  if (found && markdown) editor.commands.insertContentAt(found.from, markdown, { contentType: "markdown" });
}

/** Uploads in progress in an editor, for tests. */
export const pendingUploads = (editor: Editor): number => uploads.getState(editor.state)?.find().length ?? 0;
