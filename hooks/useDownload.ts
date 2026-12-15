import { useState, useEffect, useCallback } from 'react';
import { Alert } from 'react-native';

import { FileItem } from '../types/server';
import { downloadAndSave } from '../lib/download';

export function useDownload(
  authHeaders: Record<string, string>,
  visible: boolean
) {
  const [progress, setProgress] = useState<number | null>(null);

  useEffect(() => {
    if (!visible) setProgress(null);
  }, [visible]);

  const download = useCallback(
    async (item: FileItem) => {
      if (progress !== null) return;
      setProgress(0);
      try {
        const result = await downloadAndSave(item, authHeaders, setProgress);
        if (result) {
          Alert.alert(
            '✓ Saved',
            `"${item.name}"\n\nSaved to ${result.destination}.`,
            [{ text: 'OK' }]
          );
        }
        // result === null -> user cancelled the folder picker; silent
      } catch (e: any) {
        Alert.alert('Save failed', e?.message || 'Unknown error');
      } finally {
        setProgress(null);
      }
    },
    [authHeaders, progress]
  );

  return { download, progress };
}