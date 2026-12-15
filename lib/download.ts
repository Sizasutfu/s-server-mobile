import * as FileSystem from 'expo-file-system/legacy';
import { Asset } from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

import { FileItem } from '../types/server';
import { getExtension } from './kinds';

// Scratch space inside the app's persistent private storage.
// Final destination is Photos/Gallery (MediaLibrary) or the user-chosen
// folder (Storage Access Framework).
const DOWNLOAD_DIR = (FileSystem.documentDirectory || '') + 's-server-downloads/';

async function ensureDir() {
  const info = await FileSystem.getInfoAsync(DOWNLOAD_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(DOWNLOAD_DIR, { intermediates: true });
  }
}

function sanitize(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 200);
}

function mimeFor(item: FileItem): string {
  if (item.kind === 'image') return 'image/*';
  if (item.kind === 'video') return 'video/*';
  const ext = getExtension(item.name);
  const map: Record<string, string> = {
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    js: 'application/javascript',
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    pdf: 'application/pdf',
    zip: 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

export interface DownloadResult {
  uri: string;
  size: number;
}

export async function downloadFile(
  item: FileItem,
  authHeaders: Record<string, string>,
  onProgress?: (pct: number) => void
): Promise<DownloadResult> {
  await ensureDir();
  const filename = sanitize(item.name);
  const dest = DOWNLOAD_DIR + filename;

  try {
    const existing = await FileSystem.getInfoAsync(dest);
    if (existing.exists) {
      await FileSystem.deleteAsync(dest, { idempotent: true });
    }
  } catch {
    // ignore — best-effort cleanup
  }

  const resumable = FileSystem.createDownloadResumable(
    item.url,
    dest,
    { headers: authHeaders },
    (p) => {
      if (p.totalBytesExpectedToWrite > 0) {
        onProgress?.(p.totalBytesWritten / p.totalBytesExpectedToWrite);
      }
    }
  );

  const result = await resumable.downloadAsync();
  if (!result) throw new Error('Download cancelled');
  if (result.status !== 200) {
    throw new Error(`Download failed (HTTP ${result.status})`);
  }

  let size = item.bytes;
  try {
    const info = await FileSystem.getInfoAsync(result.uri);
    if (info.exists && !info.isDirectory) {
      size = info.size;
    }
  } catch {
    // keep item.bytes
  }

  return { uri: result.uri, size };
}

/**
 * Save an image or video to the phone's gallery (Photos / Videos app).
 * Uses the new class-based expo-media-library API: Asset.create(uri).
 */
export async function saveMediaToGallery(uri: string): Promise<void> {
  await Asset.create(uri);
}

/**
 * Save any file to a user-chosen folder via Android's Storage Access Framework.
 * The system folder picker appears; user picks e.g. Downloads; file is written
 * there directly and is visible in the Files app.
 *
 * iOS has no SAF — falls back to the share sheet ("Save to Files").
 */
export async function saveToFilesFolder(
  uri: string,
  filename: string,
  mimeType: string
): Promise<{ saved: boolean; uri?: string; message?: string }> {
  if (Platform.OS !== 'android') {
    if (!(await Sharing.isAvailableAsync())) {
      throw new Error('Sharing is not available');
    }
    await Sharing.shareAsync(uri, { mimeType, dialogTitle: 'Save to Files' });
    return { saved: true, message: 'Opened share sheet' };
  }

  const permissions =
    await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!permissions.granted) {
    return { saved: false, message: 'Folder selection cancelled' };
  }

  const destUri = await FileSystem.StorageAccessFramework.createFileAsync(
    permissions.directoryUri,
    filename,
    mimeType
  );

  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: 'base64',
  });
  await FileSystem.writeAsStringAsync(destUri, base64, {
    encoding: 'base64',
  });

  return { saved: true, uri: destUri, message: 'Saved' };
}

/**
 * One-tap save:
 *   - Images / videos → Photos / Videos gallery
 *   - Other files     → SAF folder picker (Android) or share sheet (iOS)
 *
 * Returns null if the user cancelled the folder picker.
 */
export async function downloadAndSave(
  item: FileItem,
  authHeaders: Record<string, string>,
  onProgress?: (pct: number) => void
): Promise<{ destination: string; size: number } | null> {
  const result = await downloadFile(item, authHeaders, onProgress);

  if (item.kind === 'image') {
    await saveMediaToGallery(result.uri);
    return {
      destination: 'Photos / Gallery',
      size: result.size,
    };
  }

  if (item.kind === 'video') {
    await saveMediaToGallery(result.uri);
    return {
      destination: 'Videos / Gallery',
      size: result.size,
    };
  }

  const saveRes = await saveToFilesFolder(
    result.uri,
    sanitize(item.name),
    mimeFor(item)
  );
  if (!saveRes.saved) return null; // user cancelled — silent

  return {
    destination: 'the folder you chose',
    size: result.size,
  };
}