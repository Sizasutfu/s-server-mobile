import { useEffect, useState } from 'react';
import {
  Modal,
  View,
  Text,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { WebView } from 'react-native-webview';

import { FileItem } from '../types/server';
import { getExtension } from '../lib/kinds';
import { useDownload } from '../hooks/useDownload';

interface Props {
  visible: boolean;
  item: FileItem | null;
  authHeaders: Record<string, string>;
  onClose: () => void;
}

const HTML_EXTS = new Set(['html', 'htm']);

export function TextModal({ visible, item, authHeaders, onClose }: Props) {
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [webError, setWebError] = useState<string | null>(null);
  const [renderHtml, setRenderHtml] = useState(true);
  const [webLoading, setWebLoading] = useState(false);

  const { download, progress } = useDownload(authHeaders, visible);

  const isHtml = !!item && HTML_EXTS.has(getExtension(item.name));
  const showWebView = isHtml && renderHtml;

  useEffect(() => {
    if (!visible || !item) return;
    setContent(null);
    setError(null);
    setWebError(null);
    setRenderHtml(true);

    if (HTML_EXTS.has(getExtension(item.name))) {
      return; // WebView handles the fetch
    }
    fetchText();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, item?.url]);

  useEffect(() => {
    if (!visible || !item) return;
    const html = HTML_EXTS.has(getExtension(item.name));
    if (html && !renderHtml) {
      fetchText();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderHtml]);

  async function fetchText() {
    if (!item) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(item.url, {
        headers: authHeaders,
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let text = await res.text();

      if (getExtension(item.name) === 'json') {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          // not valid JSON — leave raw
        }
      }

      setContent(text);
    } catch (e: any) {
      setError(e?.message || 'Failed to load file');
    } finally {
      setLoading(false);
    }
  }

  if (!item) return null;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
      presentationStyle="fullScreen"
    >
      <View style={styles.container}>
        <View style={styles.header}>
          <View style={{ flex: 1 }}>
            <Text style={styles.title} numberOfLines={1}>{item.name}</Text>
            <Text style={styles.subtitle}>
              {getExtension(item.name).toUpperCase() || 'TEXT'} · {item.size || '—'}
            </Text>
          </View>

          {isHtml && (
            <Pressable
              style={styles.toggleBtn}
              onPress={() => setRenderHtml(v => !v)}
              hitSlop={8}
            >
              <Text style={styles.toggleText}>
                {renderHtml ? 'Source' : 'Render'}
              </Text>
            </Pressable>
          )}

          <Pressable
            style={styles.iconBtn}
            onPress={() => download(item)}
            disabled={progress !== null}
            hitSlop={8}
          >
            <Text style={styles.iconText}>
              {progress !== null
                ? `${Math.round(progress * 100)}%`
                : '⇩'}
            </Text>
          </Pressable>

          <Pressable style={styles.iconBtn} onPress={onClose} hitSlop={8}>
            <Text style={styles.iconText}>✕</Text>
          </Pressable>
        </View>

        {showWebView ? (
          <View style={styles.webWrap}>
            <WebView
              source={{ uri: item.url, headers: authHeaders }}
              style={styles.webview}
              onLoadStart={() => {
                setWebLoading(true);
                setWebError(null);
              }}
              onLoadEnd={() => setWebLoading(false)}
              onError={(e: any) => {
                setWebLoading(false);
                setWebError(e?.nativeEvent?.description || 'Failed to load page');
              }}
              onHttpError={(e: any) => {
                setWebLoading(false);
                const code = e?.nativeEvent?.statusCode;
                if (code) setWebError(`Server returned ${code}`);
              }}
              originWhitelist={['*']}
              javaScriptEnabled
              domStorageEnabled
              scalesPageToFit
              startInLoadingState={false}
            />
            {webLoading && (
              <View style={styles.webOverlay} pointerEvents="none">
                <ActivityIndicator color="#8ab4e8" size="large" />
              </View>
            )}
            {webError && !webLoading && (
              <View style={styles.webOverlay}>
                <Text style={styles.webErrorText}>{webError}</Text>
                <Pressable
                  style={styles.retryBtn}
                  onPress={() => setRenderHtml(true)}
                >
                  <Text style={styles.retryText}>Dismiss</Text>
                </Pressable>
              </View>
            )}
          </View>
        ) : (
          <>
            {loading && (
              <View style={styles.center}>
                <ActivityIndicator color="#8ab4e8" />
              </View>
            )}

            {error && (
              <View style={styles.center}>
                <Text style={styles.errorText}>{error}</Text>
              </View>
            )}

            {content !== null && (
              <ScrollView
                style={styles.body}
                contentContainerStyle={{ padding: 16 }}
                showsVerticalScrollIndicator
              >
                <Text style={styles.code} selectable>{content}</Text>
              </ScrollView>
            )}
          </>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#16181c' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 48,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderColor: '#333',
  },
  title: { color: '#e6edf3', fontSize: 15, fontWeight: '600' },
  subtitle: { color: '#8b949e', fontSize: 12, marginTop: 2 },
  toggleBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: '#2c5f96',
    marginLeft: 8,
  },
  toggleText: { color: '#fff', fontSize: 12, fontWeight: '600' },
  iconBtn: {
    minWidth: 44,
    height: 36,
    paddingHorizontal: 8,
    borderRadius: 18,
    backgroundColor: '#252525',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  iconText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  body: { flex: 1 },
  code: {
    color: '#e6edf3',
    fontSize: 13,
    fontFamily: 'monospace',
    lineHeight: 19,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  errorText: { color: '#ff8a80', fontSize: 14, textAlign: 'center' },

  webWrap: { flex: 1, backgroundColor: '#000' },
  webview: { flex: 1, backgroundColor: '#fff' },
  webOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  webErrorText: {
    color: '#ff8a80',
    fontSize: 14,
    textAlign: 'center',
    marginBottom: 16,
  },
  retryBtn: {
    paddingVertical: 10,
    paddingHorizontal: 20,
    borderRadius: 8,
    backgroundColor: '#2c5f96',
  },
  retryText: { color: '#fff', fontSize: 14, fontWeight: '600' },
});