import {
  Modal,
  View,
  Text,
  Pressable,
  StyleSheet,
} from 'react-native';

import { FileItem } from '../types/server';
import { getExtension } from '../lib/kinds';
import { useDownload } from '../hooks/useDownload';

interface Props {
  visible: boolean;
  item: FileItem | null;
  authHeaders: Record<string, string>;
  onClose: () => void;
}

export function InfoModal({ visible, item, authHeaders, onClose }: Props) {
  const { download, progress } = useDownload(authHeaders, visible);
  if (!item) return null;

  const ext = getExtension(item.name);

  return (
    <Modal
      visible={visible}
      animationType="fade"
      onRequestClose={onClose}
      transparent
    >
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <View style={styles.card}>
          <Text style={styles.name} numberOfLines={2}>{item.name}</Text>
          <Text style={styles.kind}>{item.kind}</Text>

          <View style={styles.row}>
            <Text style={styles.label}>Type</Text>
            <Text style={styles.value}>{ext ? ext.toUpperCase() : '—'}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>Size</Text>
            <Text style={styles.value}>{item.size || '—'}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>URL</Text>
            <Text style={styles.value} numberOfLines={2} selectable>
              {item.url}
            </Text>
          </View>

          <Text style={styles.note}>
            This file type can't be previewed in the app. Tap Download to save
            it or open it in another app.
          </Text>

          <View style={styles.actions}>
            <Pressable
              style={[styles.btn, styles.btnPrimary, progress !== null && { opacity: 0.7 }]}
              onPress={() => download(item)}
              disabled={progress !== null}
            >
              <Text style={styles.btnTextPrimary}>
                {progress !== null
                  ? `Downloading ${Math.round(progress * 100)}%`
                  : '⇩  Download'}
              </Text>
            </Pressable>
            <Pressable style={styles.btn} onPress={onClose}>
              <Text style={styles.btnText}>Close</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.7)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#252525',
    borderRadius: 14,
    padding: 20,
  },
  name: { color: '#e6edf3', fontSize: 17, fontWeight: '600' },
  kind: {
    color: '#8b949e',
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: 4,
    marginBottom: 16,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 8,
    borderTopWidth: 1,
    borderColor: '#333',
  },
  label: {
    width: 60,
    color: '#8b949e',
    fontSize: 13,
  },
  value: {
    flex: 1,
    color: '#e6edf3',
    fontSize: 13,
    fontFamily: 'monospace',
  },
  note: {
    color: '#8b949e',
    fontSize: 12,
    lineHeight: 18,
    marginTop: 16,
  },
  actions: {
    marginTop: 20,
    gap: 10,
  },
  btn: {
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    backgroundColor: '#333',
  },
  btnText: { color: '#e6edf3', fontSize: 15, fontWeight: '600' },
  btnPrimary: { backgroundColor: '#2c5f96' },
  btnTextPrimary: { color: '#fff', fontSize: 15, fontWeight: '600' },
});