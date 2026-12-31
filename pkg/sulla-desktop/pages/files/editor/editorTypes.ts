// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Kept free of editor components so the File Manager (also bundled into the Files web UI) can ask
// "does this open in the document editor?" without pulling CodeMirror into that bundle.
export const documentEditorExtensions = {
  markdown: ['.sulla', '.sulla.md', '.md'],
  text: ['.txt'],
  html: ['.html', '.htm'],
  code: [
    '.json', '.jsonc', '.yaml', '.yml', '.log', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
    '.py', '.sh', '.bash', '.zsh', '.css', '.scss', '.sql', '.toml', '.ini', '.xml', '.go', '.rs',
    '.java', '.rb', '.php', '.c', '.h', '.cpp', '.swift', '.kt', '.env.example', '.conf',
  ],
} as const;

const documentEditorFileNames = { code: ['dockerfile', 'makefile'] } as const;

export type DocumentEditorTypeId = keyof typeof documentEditorExtensions;

export function documentEditorTypeIdForPath(path:string):DocumentEditorTypeId | undefined {
  const normalized = path.toLowerCase();
  const fileName = normalized.slice(normalized.lastIndexOf('/') + 1);
  return (Object.keys(documentEditorExtensions) as DocumentEditorTypeId[]).find(id => {
    const matchesExtension = documentEditorExtensions[id].some(extension => normalized.endsWith(extension));
    const matchesName = id === 'code' && documentEditorFileNames.code.some(name => name === fileName);
    return matchesExtension || matchesName;
  });
}

export function supportsDocumentEditor(path:string):boolean { return Boolean(documentEditorTypeIdForPath(path)) }
