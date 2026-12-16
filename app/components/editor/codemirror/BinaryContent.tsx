import type { EditorDocument } from './CodeMirrorEditor';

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

  if (mime) {
    return (
      <div className="flex items-center justify-center absolute inset-0 z-10 overflow-auto bg-bolt-elements-background-depth-2 p-6">
        <img
          src={`data:${mime};base64,${doc.value}`}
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
