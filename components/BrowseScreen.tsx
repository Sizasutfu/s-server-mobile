import { useState, useEffect } from 'react';
import {
  View,
  Text,
  FlatList,
  Pressable,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Image } from 'expo-image';

import { ServerConfig, FileItem, Listing } from '../types/server';
import { fetchListingHtml, buildUrl, getAuthHeaders } from '../lib/server';
import { parseListing } from '../lib/parser';
import { isTextFile, getExtension } from '../lib/kinds';
import { MediaModal } from './MediaModal';
import { TextModal } from './TextModal';
import { InfoModal } from './InfoModal';

const TEXT_SIZE_LIMIT = 500 * 1024;

export function BrowseScreen({
  config,
  onLogout,
}: {
  config: ServerConfig;
  onLogout: () => void;
}) {
  const [path, setPath] = useState('/');
  const [listing, setListing] = useState<Listing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // null = not loaded yet; never render media with a placeholder {}.
  const [authHeaders, setAuthHeaders] = useState<Record<string, string> | null>(null);

  const [mediaItem, setMediaItem] = useState<FileItem | null>(null);
  const [textItem, setTextItem] = useState<FileItem | null>(null);
  const [infoItem, setInfoItem] = useState<FileItem | null>(null);

  useEffect(() => {
    load(path);
  }, [path]);

  async function load(p: string) {
    setBusy(true);
    setError(null);
    try {
      // Re-read the token on every load so media always uses the current one.
      setAuthHeaders(await getAuthHeaders());
      const html = await fetchListingHtml(config, p);
      const parsed = parseListing(html, buildUrl(config, p));
      setListing(parsed);
    } catch (e: any) {
      setError(e?.message || 'Failed to load');
    } finally {
      setBusy(false);
    }
  }

  function handleTap(item: FileItem) {
    if (item.isDirectory) {
      const next = path.endsWith('/') ? path + item.href : path + '/' + item.href;
      setPath(next);
      return;
    }
    if (item.kind === 'image' || item.kind === 'video') {
      setMediaItem(item);
      return;
    }
    if (isTextFile(item.name) && item.bytes <= TEXT_SIZE_LIMIT) {
      setTextItem(item);
      return;
    }
    setInfoItem(item);
  }

  function goUp() {
    const parts = path.split('/').filter(Boolean);
    parts.pop();
    setPath('/' + parts.join('/') + (parts.length ? '/' : ''));
  }

  function iconFor(item: FileItem): string {
    if (item.kind === 'folder') return '📁';
    if (item.kind === 'image') return '🖼';
    if (item.kind === 'video') return '🎬';
    const ext = getExtension(item.name);
    if (ext === 'pdf') return '📕';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2'].includes(ext)) return '🗜️';
    if (['txt', 'md', 'markdown', 'log'].includes(ext)) return '📝';
    if (['html', 'htm'].includes(ext)) return '🌐';
    if (['json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg'].includes(ext)) return '⚙️';
    if (['py', 'js', 'ts', 'jsx', 'tsx', 'java', 'kt', 'c', 'cpp', 'h', 'rs', 'go', 'rb', 'php', 'sh', 'bat', 'ps1'].includes(ext)) return '💻';
    if (['csv', 'tsv', 'xls', 'xlsx'].includes(ext)) return '📊';
    return '📄';
  }

  function renderThumb(item: FileItem) {
    if (item.kind === 'image' && authHeaders) {
      return (
        <Image
          source={{ uri: item.url, headers: authHeaders }}
          style={styles.thumb}
          contentFit="cover"
          transition={120}
        />
      );
    }
    return (
      <View style={[styles.thumb, styles.thumbPlaceholder]}>
        <Text style={styles.thumbIcon}>{iconFor(item)}</Text>
      </View>
    );
  }

  function renderItem({ item }: { item: FileItem }) {
    return (
      <Pressable style={styles.row} onPress={() => handleTap(item)}>
        {renderThumb(item)}
        <View style={styles.rowText}>
          <Text style={styles.name} numberOfLines={1}>{item.name}</Text>
          <Text style={styles.meta}>
            {item.kind} · {item.size || '—'}
          </Text>
        </View>
      </Pressable>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.path} numberOfLines={1}>{path}</Text>
          <Text style={styles.conn}>{config.host}:{config.port}</Text>
        </View>
        <Pressable onPress={onLogout} style={styles.logoutBtn}>
          <Text style={styles.logoutText}>Disconnect</Text>
        </Pressable>
      </View>

      <View style={styles.nav}>
        <Pressable onPress={() => setPath('/')} style={styles.navBtn}>
          <Text style={styles.navText}>⌂ Home</Text>
        </Pressable>
        {path !== '/' && (
          <Pressable onPress={goUp} style={styles.navBtn}>
            <Text style={styles.navText}>↑ Up</Text>
          </Pressable>
        )}
        <Pressable onPress={() => load(path)} style={styles.navBtn}>
          <Text style={styles.navText}>⟳ Refresh</Text>
        </Pressable>
      </View>

      {busy && <ActivityIndicator color="#8ab4e8" style={{ marginTop: 20 }} />}

      {error && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      )}

      {!busy && listing && (
        <FlatList
          data={listing.items}
          keyExtractor={(it) => it.url}
          renderItem={renderItem}
          ItemSeparatorComponent={() => <View style={styles.sep} />}
          contentContainerStyle={{ paddingBottom: 32 }}
          ListEmptyComponent={<Text style={styles.empty}>Empty folder</Text>}
        />
      )}

      <MediaModal
        visible={mediaItem !== null}
        item={mediaItem}
        authHeaders={authHeaders ?? {}}
        onClose={() => setMediaItem(null)}
      />
      <TextModal
        visible={textItem !== null}
        item={textItem}
        authHeaders={authHeaders ?? {}}
        onClose={() => setTextItem(null)}
      />
      <InfoModal
        visible={infoItem !== null}
        item={infoItem}
        authHeaders={authHeaders ?? {}}
        onClose={() => setInfoItem(null)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#16181c' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    borderBottomWidth: 1,
    borderColor: '#333',
  },
  path: { fontSize: 16, color: '#e6edf3', fontWeight: '600' },
  conn: { fontSize: 12, color: '#8b949e', marginTop: 2 },
  logoutBtn: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 6,
    backgroundColor: '#252525',
  },
  logoutText: { color: '#ff8a80', fontSize: 13 },
  nav: { flexDirection: 'row', padding: 12, gap: 8 },
  navBtn: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 6,
    backgroundColor: '#252525',
  },
  navText: { color: '#8ab4e8', fontSize: 13 },
  row: { flexDirection: 'row', alignItems: 'center', padding: 12 },
  thumb: {
    width: 56,
    height: 56,
    borderRadius: 8,
    backgroundColor: '#252525',
    marginRight: 12,
  },
  thumbPlaceholder: { alignItems: 'center', justifyContent: 'center' },
  thumbIcon: { fontSize: 26 },
  rowText: { flex: 1 },
  name: { color: '#e6edf3', fontSize: 15 },
  meta: { color: '#8b949e', fontSize: 12, marginTop: 2 },
  sep: { height: 1, backgroundColor: '#252525' },
  empty: {
    color: '#666',
    textAlign: 'center',
    padding: 32,
    fontStyle: 'italic',
  },
  errorBox: {
    backgroundColor: '#3a1f1f',
    padding: 12,
    margin: 12,
    borderRadius: 8,
  },
  errorText: { color: '#ff8a80' },
});