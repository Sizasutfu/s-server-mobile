import { useEffect, useState } from 'react';
import {
  View,
  Text,
  ActivityIndicator,
  StyleSheet,
  Pressable,
  Alert,
  NativeModules,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { BrowseScreen } from './components/BrowseScreen';
import { ServerConfig } from './types/server';

const { PythonServerModule } = NativeModules;

const LOCAL_CONFIG: ServerConfig = { host: '127.0.0.1', port: 8000 };
const SHARED_STORAGE = '/storage/emulated/0';

type Phase = 'perm' | 'starting' | 'ready' | 'error';

export default function App() {
  const [phase, setPhase] = useState<Phase>('perm');
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [rootPath, setRootPath] = useState<string>(SHARED_STORAGE);

  useEffect(() => {
    checkAndStart();
  }, []);

  async function checkAndStart() {
    try {
      const granted: boolean = await PythonServerModule.checkStoragePermission();
      if (!granted) {
        setPhase('perm');
        return;
      }
      await startServer(SHARED_STORAGE);
    } catch (e: any) {
      setError(String(e?.message || e));
      setPhase('error');
    }
  }

  async function requestPerm() {
    try {
      await PythonServerModule.requestStoragePermission();
      Alert.alert(
        'Grant "All files access"',
        'Toggle the switch on the next screen, then come back. Tap "Done" when you return.',
        [
          {
            text: 'Done',
            onPress: () => {
              setTimeout(checkAndStart, 500);
            },
          },
        ]
      );
    } catch (e: any) {
      setError(String(e?.message || e));
      setPhase('error');
    }
  }

  async function startServer(root: string) {
    setPhase('starting');
    try {
      const c: string = await PythonServerModule.startServer(8000, root);
      setCode(c);
      setRootPath(root);
      await new Promise((r) => setTimeout(r, 1500));
      setPhase('ready');
    } catch (e: any) {
      setError(String(e?.message || e));
      setPhase('error');
    }
  }

  if (phase === 'perm') {
    return (
      <SafeAreaProvider>
        <StatusBar style="light" />
        <SafeAreaView style={styles.center}>
          <Text style={styles.title}>Storage permission needed</Text>
          <Text style={styles.body}>
            S-Server needs "All files access" to browse your phone's files.
          </Text>
          <Pressable style={styles.btn} onPress={requestPerm}>
            <Text style={styles.btnText}>Grant permission</Text>
          </Pressable>
          <Pressable
            style={[styles.btn, styles.btnSecondary]}
            onPress={() => startServer('/data/data/com.sizasutfu.sserver/files')}
          >
            <Text style={styles.btnText}>Skip (empty folder)</Text>
          </Pressable>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  if (phase === 'starting') {
    return (
      <SafeAreaProvider>
        <StatusBar style="light" />
        <SafeAreaView style={styles.center}>
          <ActivityIndicator color="#8ab4e8" size="large" />
          <Text style={styles.body}>Starting local S-Server…</Text>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  if (phase === 'error') {
    return (
      <SafeAreaProvider>
        <StatusBar style="light" />
        <SafeAreaView style={styles.center}>
          <Text style={styles.title}>Failed to start server</Text>
          <Text style={styles.body}>{error || 'Unknown error'}</Text>
          <Pressable style={styles.btn} onPress={checkAndStart}>
            <Text style={styles.btnText}>Retry</Text>
          </Pressable>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <View style={{ flex: 1 }}>
        <BrowseScreen
          config={LOCAL_CONFIG}
          onLogout={() => {
            Alert.alert(
              'S-Server is running',
              `Serving: ${rootPath}\nAccess code: ${code}\n\nFrom another device on the same Wi-Fi, open:\nhttp://<this-phone-ip>:8000`,
              [{ text: 'OK' }]
            );
          }}
        />
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    backgroundColor: '#16181c',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  title: {
    color: '#e6edf3',
    fontSize: 20,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 12,
  },
  body: {
    color: '#8b949e',
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 24,
  },
  btn: {
    paddingVertical: 14,
    paddingHorizontal: 28,
    borderRadius: 10,
    backgroundColor: '#2c5f96',
    marginTop: 12,
    minWidth: 200,
    alignItems: 'center',
  },
  btnSecondary: {
    backgroundColor: '#252525',
  },
  btnText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});