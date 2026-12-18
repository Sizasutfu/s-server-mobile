import { useEffect, useState } from 'react';
import {
  Modal,
  View,
  Text,
  Pressable,
  StyleSheet,
} from 'react-native';
import { Image } from 'expo-image';
import { VideoView, useVideoPlayer } from 'expo-video';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
} from 'react-native-reanimated';

import { FileItem } from '../types/server';
import { useDownload } from '../hooks/useDownload';
import { getAuthHeaders } from '../lib/server';

interface Props {
  visible: boolean;
  item: FileItem | null;
  authHeaders: Record<string, string>;
  onClose: () => void;
}

export function MediaModal({ visible, item, authHeaders, onClose }: Props) {
  const [headers, setHeaders] = useState<Record<string, string> | null>(null);

  useEffect(() => {
    if (!visible) return;
    let live = true;
    setHeaders(null);
    getAuthHeaders()
      .then((h) => {
        if (!live) return;
        const merged = { ...authHeaders, ...h };
        console.log('[media] auth keys:', Object.keys(merged), item?.url);
        setHeaders(merged);
      })
      .catch(() => live && setHeaders(authHeaders));
    return () => {
      live = false;
    };
  }, [visible, item?.url]);

  const { download, progress } = useDownload(headers ?? authHeaders, visible);
  if (!item) return null;

  return (
    <Modal
      visible={visible}
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
      presentationStyle="fullScreen"
    >
      <GestureHandlerRootView style={{ flex: 1 }}>
        <View style={styles.container}>
          <View style={styles.header}>
            <Text style={styles.title} numberOfLines={1}>
              {item.name}
            </Text>

            <Pressable
              style={styles.iconBtn}
              onPress={() => download(item)}
              disabled={progress !== null}
              hitSlop={12}
            >
              <Text style={styles.iconText}>
                {progress !== null
                  ? `${Math.round(progress * 100)}%`
                  : '⇩'}
              </Text>
            </Pressable>

            <Pressable style={styles.iconBtn} onPress={onClose} hitSlop={12}>
              <Text style={styles.iconText}>✕</Text>
            </Pressable>
          </View>

          {headers && item.kind === 'image' && (
            <ZoomableImage url={item.url} authHeaders={headers} />
          )}
          {headers && item.kind === 'video' && (
            <VideoPlayerView
              key={item.url}
              url={item.url}
              authHeaders={headers}
            />
          )}
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

function ZoomableImage({
  url,
  authHeaders,
}: {
  url: string;
  authHeaders: Record<string, string>;
}) {
  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const savedTx = useSharedValue(0);
  const savedTy = useSharedValue(0);

  useEffect(() => {
    scale.value = 1;
    savedScale.value = 1;
    tx.value = 0;
    ty.value = 0;
    savedTx.value = 0;
    savedTy.value = 0;
  }, [url]);

  const pinch = Gesture.Pinch()
    .onUpdate((e) => {
      const next = savedScale.value * e.scale;
      scale.value = Math.max(1, Math.min(next, 5));
    })
    .onEnd(() => {
      savedScale.value = scale.value;
      if (scale.value <= 1.01) {
        tx.value = withSpring(0);
        ty.value = withSpring(0);
        savedTx.value = 0;
        savedTy.value = 0;
      }
    });

  const pan = Gesture.Pan()
    .onUpdate((e) => {
      if (scale.value > 1) {
        tx.value = savedTx.value + e.translationX;
        ty.value = savedTy.value + e.translationY;
      }
    })
    .onEnd(() => {
      savedTx.value = tx.value;
      savedTy.value = ty.value;
    });

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      if (scale.value > 1) {
        scale.value = withSpring(1);
        savedScale.value = 1;
        tx.value = withSpring(0);
        ty.value = withSpring(0);
        savedTx.value = 0;
        savedTy.value = 0;
      } else {
        scale.value = withSpring(2);
        savedScale.value = 2;
      }
    });

  const composed = Gesture.Simultaneous(pinch, pan, doubleTap);
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: tx.value },
      { translateY: ty.value },
      { scale: scale.value },
    ],
  }));

  return (
    <GestureDetector gesture={composed}>
      <Animated.View style={[styles.mediaBox, animatedStyle]}>
        <Image
          source={{ uri: url, headers: authHeaders }}
          style={styles.image}
          contentFit="contain"
          transition={150}
        />
      </Animated.View>
    </GestureDetector>
  );
}

function VideoPlayerView({
  url,
  authHeaders,
}: {
  url: string;
  authHeaders: Record<string, string>;
}) {
  const player = useVideoPlayer(
    { uri: url, headers: authHeaders },
    (p) => {
      p.loop = false;
    }
  );

  return (
    <View style={styles.mediaBox}>
      <VideoView
        player={player}
        style={styles.video}
        nativeControls
        fullscreenOptions={{ enable: true }}
        contentFit="contain"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 48,
    paddingBottom: 12,
    backgroundColor: 'rgba(0,0,0,0.65)',
  },
  title: { flex: 1, color: '#fff', fontSize: 15, fontWeight: '600', marginRight: 8 },
  iconBtn: {
    minWidth: 44,
    height: 36,
    paddingHorizontal: 8,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.15)',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  iconText: { color: '#fff', fontSize: 16, fontWeight: '700' },
  mediaBox: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#000',
  },
  image: { width: '100%', height: '100%' },
  video: { width: '100%', height: '100%', backgroundColor: '#000' },
});