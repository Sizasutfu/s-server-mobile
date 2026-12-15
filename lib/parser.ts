import { parse } from 'node-html-parser';
import { FileItem, FileKind, Listing } from '../types/server';

function resolveUrl(base: string, rel: string): string {
  if (rel.startsWith('http://') || rel.startsWith('https://')) return rel;
  if (rel.startsWith('/')) {
    const m = base.match(/^(https?:\/\/[^/]+)/);
    return (m ? m[1] : base) + rel;
  }
  const baseDir = base.endsWith('/')
    ? base
    : base.substring(0, base.lastIndexOf('/') + 1);
  return baseDir + rel;
}

export function parseListing(html: string, baseUrl: string): Listing {
  const root = parse(html);

  const h1 = root.querySelector('h1')?.textContent || '';
  const match = h1.match(/Index of (.+)/);
  const path = match ? match[1].trim() : '/';

  const items: FileItem[] = [];

  root.querySelectorAll('tr[data-kind]').forEach((row) => {
    const kind = (row.getAttribute('data-kind') || 'file') as FileKind;
    const link = row.querySelector('a');
    if (!link) return;

    const href = link.getAttribute('href') || '';
    const name = link.textContent.trim();
    if (!name || name === '..') return;

    const size = row.querySelector('.size')?.textContent.trim() || '—';
    const bytesRaw = parseInt(row.getAttribute('data-size') || '0', 10);

    items.push({
      name,
      kind,
      size,
      bytes: isNaN(bytesRaw) ? 0 : bytesRaw,
      href,
      url: resolveUrl(baseUrl, href),
      isDirectory: kind === 'folder',
    });
  });

  return { path, items };
}