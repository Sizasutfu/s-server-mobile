const {
  withProjectBuildGradle,
  withAppBuildGradle,
  withAndroidManifest,
  withGradleProperties,
  withDangerousMod,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const CHAQUOPY_VERSION = '17.0.0';
const KOTLIN_SRC = path.join(__dirname, 'kotlin');
const PYTHON_SRC = path.join(__dirname, 'python');

const SUPPORTED_ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64'];

/**
 * Compute the ABI list from the EAS profile env var.
 * `preview-arm64` sets ORG_GRADLE_PROJECT_reactNativeArchitectures=arm64-v8a.
 * Fall back to arm64-only for the smallest APK — every modern phone is arm64.
 */
function computeAbis() {
  const raw = process.env.ORG_GRADLE_PROJECT_reactNativeArchitectures || '';
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((a) => SUPPORTED_ABIS.includes(a));
  return list.length ? list : ['arm64-v8a'];
}

function detectBuildPython() {
  const candidates = ['/usr/bin/python3', '/usr/local/bin/python3'];
  for (const p of candidates) {
    try {
      const out = execSync(`${p} --version 2>&1`, { encoding: 'utf8' });
      const m = out.match(/Python (\d+\.\d+)/);
      if (m) return { path: p, version: m[1] };
    } catch {
      // try next candidate
    }
  }
  return { path: '/usr/bin/python3', version: '3.14' };
}

function withProjectGradle(config) {
  return withProjectBuildGradle(config, (cfg) => {
    let c = cfg.modResults.contents;

    if (!c.includes('chaquo.com/maven')) {
      c = c.replace(
        /(buildscript\s*\{[\s\S]*?repositories\s*\{)/,
        `$1\n        maven { url "https://chaquo.com/maven" }`
      );
    }

    if (!c.includes('com.chaquo.python:gradle')) {
      c = c.replace(
        /(buildscript\s*\{[\s\S]*?dependencies\s*\{)/,
        `$1\n        classpath "com.chaquo.python:gradle:${CHAQUOPY_VERSION}"`
      );
    }

    if (!c.includes('chaquo.com/maven') || !c.includes('com.chaquo.python:gradle')) {
      throw new Error('withChaquopy: failed to inject Chaquopy into root build.gradle');
    }

    cfg.modResults.contents = c;
    return cfg;
  });
}

function withAbiGradleProperties(config) {
  return withGradleProperties(config, (cfg) => {
    const props = cfg.modResults;

    for (let i = props.length - 1; i >= 0; i--) {
      const p = props[i];
      if (p.type === 'property' && p.key === 'reactNativeArchitectures') {
        props.splice(i, 1);
      }
    }

    const abiLine = computeAbis().join(',');

    props.push({
      type: 'property',
      key: 'reactNativeArchitectures',
      value: abiLine,
    });

    return cfg;
  });
}

function withAppGradle(config) {
  const { path: pyPath, version: pyVersion } = detectBuildPython();
  const abiFilterLine = computeAbis()
    .map((a) => `"${a}"`)
    .join(', ');

  return withAppBuildGradle(config, (cfg) => {
    let c = cfg.modResults.contents;

    // 1. Apply Chaquopy plugin
    if (
      !c.includes('apply plugin: "com.chaquo.python"') &&
      !c.includes("apply plugin: 'com.chaquo.python'")
    ) {
      c = c.replace(
        /(apply plugin: ['"]com\.android\.application['"])/,
        `$1\napply plugin: "com.chaquo.python"`
      );
    }

    // 2. Replace any existing abiFilters with the computed list
    if (/abiFilters\s*[=+]?\s*[\[\(]?['"]/.test(c)) {
      c = c.replace(
        /abiFilters\s*[=+]?\s*[\[\(]?([^\n\]\)]*)[\]\)]?/g,
        `abiFilters ${abiFilterLine}`
      );
    } else if (/ndk\s*\{/.test(c)) {
      c = c.replace(
        /ndk\s*\{/,
        `ndk {\n            abiFilters ${abiFilterLine}`
      );
    } else {
      c = c.replace(
        /(versionName\s+['"][^'"]+['"])/,
        `$1\n        ndk {\n            abiFilters ${abiFilterLine}\n        }`
      );
    }

    // 3. chaquopy { } block — installs s-server from PyPI
    if (!c.includes('chaquopy {')) {
      const block = `
chaquopy {
    defaultConfig {
        version = "${pyVersion}"
        buildPython "${pyPath}"
        pip {
            install("s-server==0.1.2")
        }
    }
    sourceSets {
        main {
            srcDir "src/main/python"
        }
    }
}
`;
      c = c.replace(/(\ndependencies\s*\{)/, `${block}$1`);
    }

    cfg.modResults.contents = c;
    return cfg;
  });
}

function withManifest(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const app = manifest.manifest.application?.[0];

    if (app) {
      app.$['android:usesCleartextTraffic'] = 'true';
    }

    if (!manifest.manifest['uses-permission']) {
      manifest.manifest['uses-permission'] = [];
    }

    const perms = manifest.manifest['uses-permission'];
    const add = (name, extra = {}) => {
      if (!perms.find((p) => p.$['android:name'] === name)) {
        perms.push({ $: { 'android:name': name, ...extra } });
      }
    };

    add('android.permission.INTERNET');
    add('android.permission.MANAGE_EXTERNAL_STORAGE', {
      'tools:ignore': 'ScopedStorage',
    });
    add('android.permission.READ_EXTERNAL_STORAGE');
    add('android.permission.WRITE_EXTERNAL_STORAGE');

    return cfg;
  });
}

function withFiles(config) {
  return withDangerousMod(config, [
    'android',
    async (cfg) => {
      const androidRoot = cfg.modRequest.platformProjectRoot;
      const pkgName = cfg.android?.package || 'com.sizasutfu.sserver';
      const pkgDir = pkgName.replace(/\./g, path.sep);
      const javaDir = path.join(androidRoot, 'app', 'src', 'main', 'java', pkgDir);

      fs.mkdirSync(javaDir, { recursive: true });
      for (const name of ['PythonServerModule.kt', 'PythonServerPackage.kt']) {
        fs.copyFileSync(path.join(KOTLIN_SRC, name), path.join(javaDir, name));
      }

      const pyDir = path.join(androidRoot, 'app', 'src', 'main', 'python');
      fs.mkdirSync(pyDir, { recursive: true });
      fs.copyFileSync(
        path.join(PYTHON_SRC, 's_server_runner.py'),
        path.join(pyDir, 's_server_runner.py')
      );

      const mainAppPath = path.join(javaDir, 'MainApplication.kt');
      if (fs.existsSync(mainAppPath)) {
        let c = fs.readFileSync(mainAppPath, 'utf8');

        if (!c.includes('com.chaquo.python.Python')) {
          c = c.replace(
            /^(package .+)$/m,
            `$1\n\nimport com.chaquo.python.Python\nimport com.chaquo.python.android.AndroidPlatform`
          );
        }

        if (!c.includes('PythonServerPackage()')) {
          c = c.replace(
            /(PackageList\(this\)\.packages\.apply\s*\{)/,
            `$1\n            add(PythonServerPackage())`
          );
        }

        if (!c.includes('Python.start(')) {
          c = c.replace(
            /(override fun onCreate\(\)\s*\{)/,
            `$1\n    if (!Python.isStarted()) {\n        Python.start(AndroidPlatform(this))\n    }`
          );
        }

        fs.writeFileSync(mainAppPath, c);
      }

      return cfg;
    },
  ]);
}

module.exports = function withChaquopy(config) {
  config = withProjectGradle(config);
  config = withAbiGradleProperties(config);
  config = withAppGradle(config);
  config = withManifest(config);
  config = withFiles(config);
  return config;
};