import { useEffect, useState } from 'react';

import type { EditorDocument } from './CodeMirrorEditor';
import { workbenchStore } from '~/lib/stores/workbench';
import { webcontainer } from '~/lib/webcontainer';
import { path } from '~/utils/path';

/** Image formats the file preview can render from the stored base64 content. */
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

export function BinaryContent({ doc }: { doc: EditorDocument }) {
  const extension = doc.filePath.split('.').pop()?.toLowerCase() ?? '';
  const mime = IMAGE_MIME_BY_EXTENSION[extension];
  const [src, setSrc] = useState<string | undefined>(doc.value ? `data:${mime};base64,${doc.value}` : undefined);

  useEffect(() => {
    if (doc.value) {
      setSrc(`data:${mime};base64,${doc.value}`);

      return;
    }

    /*
     * Self-heal: older snapshots store binary files with blanked content (a
     * former watcher bug). The real bytes are still in the WebContainer —
     * read them and repair both the preview and the store entry, so the next
     * snapshot persists the image again.
     */
    let cancelled = false;

    void (async () => {
      try {
        const container = await webcontainer;
        const relativePath = path.relative(container.workdir, doc.filePath);
        const content = await container.fs.readFile(relativePath, 'base64');

        if (cancelled || !content) {
          return;
        }

        setSrc(`data:${mime};base64,${content}`);
        workbenchStore.files.setKey(doc.filePath, { type: 'file', content, isBinary: true });
      } catch {
        // unreadable/absent file — fall through to the placeholder
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [doc.value, doc.filePath, mime]);

  if (mime && src) {
    return (
      <div className="flex items-center justify-center absolute inset-0 z-10 overflow-auto bg-bolt-elements-background-depth-2 p-6">
        <img
          src={src}
          alt={doc.filePath}
          className="max-w-full max-h-full object-contain rounded-md shadow-md bg-bolt-elements-background-depth-1"
        />
      </div>
    );
  }

  return (
    <div className="flex items-center justify-center absolute inset-0 z-10 text-sm bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary">
      File format cannot be displayed.
    </div>
  );
}
