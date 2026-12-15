import { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { ServerConfig } from '../types/server';
import { saveConfig, login } from '../lib/server';

export function LoginScreen({
  onSuccess,
}: {
  onSuccess: (c: ServerConfig, token: string | null) => void;
}) {
  const [host, setHost] = useState('');
  const [port, setPort] = useState('8000');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConnect() {
    if (!host.trim()) {
      setError('Server address is required');
      return;
    }
    const portNum = parseInt(port, 10);
    if (isNaN(portNum) || portNum < 1 || portNum > 65535) {
      setError('Invalid port');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError('Code must be exactly 6 digits');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const config: ServerConfig = { host: host.trim(), port: portNum };
      const result = await login(config, code);
      if (!result.ok) {
        setError(result.error || 'Login failed');
        return;
      }
      await saveConfig(config);
      onSuccess(config, result.token ?? null);
    } catch (e: any) {
      setError(e?.message || 'Connection failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={{ flex: 1 }}
      >
        <ScrollView contentContainerStyle={styles.content}>
          <Text style={styles.title}>Connect</Text>
          <Text style={styles.subtitle}>
            Enter the server's LAN IP and the 6-digit code{'\n'}
            shown in the S-Server terminal.
          </Text>

          <Text style={styles.label}>Server address</Text>
          <TextInput
            style={styles.input}
            value={host}
            onChangeText={setHost}
            placeholder="192.168.1.10"
            placeholderTextColor="#5a6370"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
          />

          <Text style={styles.label}>Port</Text>
          <TextInput
            style={styles.input}
            value={port}
            onChangeText={setPort}
            placeholder="8000"
            placeholderTextColor="#5a6370"
            keyboardType="number-pad"
            editable={!busy}
          />

          <Text style={styles.label}>Access code</Text>
          <TextInput
            style={[styles.input, styles.codeInput]}
            value={code}
            onChangeText={setCode}
            placeholder="••••••"
            placeholderTextColor="#5a6370"
            keyboardType="number-pad"
            maxLength={6}
            editable={!busy}
          />

          {error && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          <Pressable
            style={[styles.button, busy && styles.buttonDisabled]}
            onPress={handleConnect}
            disabled={busy}
          >
            {busy ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.buttonText}>Connect</Text>
            )}
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#16181c' },
  content: { padding: 24 },
  title: { fontSize: 32, fontWeight: '700', color: '#8ab4e8', marginBottom: 8 },
  subtitle: { fontSize: 14, color: '#8b949e', marginBottom: 32, lineHeight: 20 },
  label: {
    fontSize: 12,
    color: '#8b949e',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 6,
    marginTop: 16,
  },
  input: {
    backgroundColor: '#252525',
    color: '#e6edf3',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 10,
    fontSize: 16,
    borderWidth: 1,
    borderColor: '#333',
  },
  codeInput: {
    fontSize: 24,
    letterSpacing: 8,
    textAlign: 'center',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  button: {
    backgroundColor: '#2c5f96',
    paddingVertical: 16,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 32,
    minHeight: 52,
    justifyContent: 'center',
  },
  buttonDisabled: { opacity: 0.5 },
  buttonText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  errorBox: {
    backgroundColor: '#3a1f1f',
    padding: 12,
    borderRadius: 8,
    marginTop: 16,
  },
  errorText: { color: '#ff8a80', fontSize: 14 },
});