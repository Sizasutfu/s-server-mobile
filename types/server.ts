export interface ServerConfig {
  host: string;
  port: number;
}

export type FileKind = 'folder' | 'image' | 'video' | 'file';

export interface FileItem {
  name: string;
  kind: FileKind;
  size: string;          // formatted, e.g. "1.2 MB" or "—"
  bytes: number;         // raw byte count, 0 for folders
  href: string;          // relative, e.g. "photo.jpg"
  url: string;           // absolute URL
  isDirectory: boolean;
}

export interface Listing {
  path: string;
  items: FileItem[];
}