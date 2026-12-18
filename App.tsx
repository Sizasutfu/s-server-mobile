import 'react-native-gesture-handler';
import React, { useState } from 'react';
import {
  View,
  Text,
  ActivityIndicator,
  StyleSheet,
  Pressable,
  Alert,
  NativeModules,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { BrowseScreen } from './components/BrowseScreen';
import { LoginScreen } from './components/LoginScreen';
import { ServerConfig } from './types/server';
import { login, logout, saveToken, clearToken } from './lib/server';

const { PythonServerModule } = NativeModules;

const LOCAL_CONFIG: ServerConfig = { host: '127.0.0.1', port: 8000 };
const SHARED_STORAGE = '/storage/emulated/0';
const APP_PRIVATE_DIR = '/data/data/com.sizasutfu.sserver/files';

type Phase =
  | 'home'
  | 'perm'
  | 'starting'
  | 'error'
  | 'login'
  | 'browse';

type Mode = 'local' | 'remote';

/** Every screen shares the same root + providers. */
function Shell({ children }: { children: React.ReactNode }) {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style="light" />
        {children}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

export default function App() {
  const [phase, setPhase] = useState<Phase>('home');
  const [mode, setMode] = useState<Mode>('local');
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [localIp, setLocalIp] = useState<string | null>(null);
  const [rootPath, setRootPath] = useState<string>(SHARED_STORAGE);
  const [remoteConfig, setRemoteConfig] = useState<ServerConfig | null>(null);
  // Bumped on each new connection so BrowseScreen remounts with fresh state.
  const [session, setSession] = useState(0);

  const serverRunning = code !== null;

  // ---------- Server mode ----------

  // Clear any prior token before authenticating against the local server.
  async function authLocal(accessCode: string) {
    await clearToken();
    try {
      await login(LOCAL_CONFIG, accessCode);
    } catch {
      // local server may not need auth; BrowseScreen surfaces real errors
    }
  }

  async function handleStartServer() {
    // Already running: just open the browser again.
    if (serverRunning && code) {
      await authLocal(code);
      setMode('local');
      setSession((s) => s + 1);
      setPhase('browse');
      return;
    }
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
              setTimeout(handleStartServer, 500);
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

      // Best-effort LAN IP lookup — null falls back to placeholder in the alert.
      try {
        const ip: string | null = await PythonServerModule.getLocalIp();
        setLocalIp(ip);
      } catch {
        setLocalIp(null);
      }

      await new Promise((r) => setTimeout(r, 1500));
      await authLocal(c);
      setMode('local');
      setSession((s) => s + 1);
      setPhase('browse');
    } catch (e: any) {
      setError(String(e?.message || e));
      setPhase('error');
    }
  }

  async function handleStopServer() {
    try {
      await PythonServerModule.stopServer();
      setCode(null);
      setLocalIp(null);
      setPhase('home');
    } catch (e: any) {
      Alert.alert('Could not stop server', String(e?.message || e));
    }
  }

  // ---------- Client mode ----------

  async function handleConnectSuccess(config: ServerConfig, token: string | null) {
    if (token) await saveToken(token);
    else await clearToken();
    setRemoteConfig(config);
    setMode('remote');
    setSession((s) => s + 1);
    setPhase('browse');
  }

  // ---------- Screens ----------

  if (phase === 'home') {
    return (
      <Shell>
        <SafeAreaView style={styles.center}>
          <Text style={styles.logo}>S-Server</Text>
          <Text style={styles.body}>
            Share this phone's files, or browse files on another S-Server.
          </Text>

          <Pressable style={styles.btn} onPress={handleStartServer}>
            <Text style={styles.btnText}>
              {serverRunning ? 'Open my server' : 'Start server'}
            </Text>
          </Pressable>

          <Pressable
            style={[styles.btn, styles.btnSecondary]}
            onPress={() => setPhase('login')}
          >
            <Text style={styles.btnText}>Connect to server</Text>
          </Pressable>

          {serverRunning && (
            <Text style={styles.hint}>Server running · {rootPath}</Text>
          )}
        </SafeAreaView>
      </Shell>
    );
  }

  if (phase === 'perm') {
    return (
      <Shell>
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
            onPress={() => startServer(APP_PRIVATE_DIR)}
          >
            <Text style={styles.btnText}>Skip (empty folder)</Text>
          </Pressable>
          <Pressable style={styles.linkBtn} onPress={() => setPhase('home')}>
            <Text style={styles.linkText}>Back</Text>
          </Pressable>
        </SafeAreaView>
      </Shell>
    );
  }

  if (phase === 'starting') {
    return (
      <Shell>
        <SafeAreaView style={styles.center}>
          <ActivityIndicator color="#8ab4e8" size="large" />
          <Text style={[styles.body, { marginTop: 16 }]}>
            Starting local S-Server…
          </Text>
        </SafeAreaView>
      </Shell>
    );
  }

  if (phase === 'error') {
    return (
      <Shell>
        <SafeAreaView style={styles.center}>
          <Text style={styles.title}>Failed to start server</Text>
          <Text style={styles.body}>{error || 'Unknown error'}</Text>
          <Pressable style={styles.btn} onPress={handleStartServer}>
            <Text style={styles.btnText}>Retry</Text>
          </Pressable>
          <Pressable
            style={[styles.btn, styles.btnSecondary]}
            onPress={() => setPhase('home')}
          >
            <Text style={styles.btnText}>Back</Text>
          </Pressable>
        </SafeAreaView>
      </Shell>
    );
  }

  if (phase === 'login') {
    return (
      <Shell>
        <View style={{ flex: 1, backgroundColor: '#16181c' }}>
          <LoginScreen onSuccess={handleConnectSuccess} />
          <SafeAreaView edges={['bottom']} style={styles.loginFooter}>
            <Pressable style={styles.linkBtn} onPress={() => setPhase('home')}>
              <Text style={styles.linkText}>← Back to home</Text>
            </Pressable>
          </SafeAreaView>
        </View>
      </Shell>
    );
  }

  // phase === 'browse'
  const activeConfig =
    mode === 'remote' && remoteConfig ? remoteConfig : LOCAL_CONFIG;
  const shareUrl = localIp
    ? `http://${localIp}:8000`
    : `http://<this-phone-ip>:8000`;

  return (
    <Shell>
      <View style={{ flex: 1 }}>
        <BrowseScreen
          key={session}
          config={activeConfig}
          onLogout={() => {
            if (mode === 'remote') {
              if (remoteConfig) logout(remoteConfig).catch(() => {});
              clearToken().catch(() => {});
              setRemoteConfig(null);
              setPhase('home');
              return;
            }
            Alert.alert(
              'S-Server is running',
              `Serving: ${rootPath}\nAccess code: ${code}\n\nFrom another device on the same Wi-Fi, open:\n${shareUrl}\n\nTap "Stop server" to shut it down, or close the app from recent apps.`,
              [
                {
                  text: 'Stop server',
                  style: 'destructive',
                  onPress: handleStopServer,
                },
                { text: 'Home', onPress: () => setPhase('home') },
                { text: 'OK' },
              ]
            );
          }}
        />
      </View>
    </Shell>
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
  logo: {
    color: '#8ab4e8',
    fontSize: 36,
    fontWeight: '700',
    marginBottom: 12,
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
  hint: {
    color: '#5a6370',
    fontSize: 12,
    marginTop: 24,
    textAlign: 'center',
  },
  btn: {
    paddingVertical: 14,
    paddingHorizontal: 28,
    borderRadius: 10,
    backgroundColor: '#2c5f96',
    marginTop: 12,
    minWidth: 220,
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
  linkBtn: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginTop: 8,
  },
  linkText: {
    color: '#8ab4e8',
    fontSize: 14,
  },
  loginFooter: {
    backgroundColor: '#16181c',
    alignItems: 'center',
  },
});