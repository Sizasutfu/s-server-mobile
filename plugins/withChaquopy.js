const {
  withProjectBuildGradle,
  withAppBuildGradle,
  withAndroidManifest,
  withDangerousMod,
} = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const CHAQUOPY_VERSION = '17.0.0';
const KOTLIN_SRC = path.join(__dirname, 'kotlin');
const PYTHON_SRC = path.join(__dirname, 'python');

/**
 * Detect the Python provided by the EAS Android build image.
 * EAS images normally have Python 3 at /usr/bin/python3.
 */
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
  // Fallback only for local prebuild inspection on Windows.
  // EAS will use the real /usr/bin/python3 path.
  return { path: '/usr/bin/python3', version: '3.10' };
}

/**
 * Add Chaquopy maven repo + Gradle plugin classpath to android/build.gradle.
 *
 * We insert into the buildscript repositories/dependencies blocks without
 * depending on the exact AGP classpath format, because Expo SDK 58 uses
 * unversioned classpath('com.android.tools.build:gradle').
 */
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

    if (!c.includes('chaquo.com/maven')) {
      throw new Error(
        'withChaquopy: failed to inject Chaquopy Maven repository into android/build.gradle'
      );
    }
    if (!c.includes('com.chaquo.python:gradle')) {
      throw new Error(
        'withChaquopy: failed to inject Chaquopy classpath into android/build.gradle'
      );
    }

    cfg.modResults.contents = c;
    return cfg;
  });
}

/**
 * Apply Chaquopy plugin, add ABI filters, and configure the Python runtime.
 */
function withAppGradle(config) {
  const { path: pyPath, version: pyVersion } = detectBuildPython();

  return withAppBuildGradle(config, (cfg) => {
    let c = cfg.modResults.contents;

    // Apply the plugin at the top of app/build.gradle
    if (
      !c.includes('apply plugin: "com.chaquo.python"') &&
      !c.includes("apply plugin: 'com.chaquo.python'")
    ) {
      c = c.replace(
        /(apply plugin: ['"]com\.android\.application['"])/,
        `$1\napply plugin: "com.chaquo.python"`
      );
    }

    // Chaquopy requires ABI filters
    if (!c.includes('abiFilters')) {
      c = c.replace(
        /(versionName\s+['"][^'"]+['"])/,
        `$1\n        ndk {\n            abiFilters "arm64-v8a", "x86_64"\n        }`
      );
    }

    // Chaquopy runtime config — installs s-server from PyPI
    if (!c.includes('chaquopy {')) {
      const block = `
chaquopy {
    defaultConfig {
        version = "${pyVersion}"
        buildPython "${pyPath}"
        pip {
            install("s-server")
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

/**
 * Add cleartext HTTP + storage permissions to AndroidManifest.xml.
 */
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

/**
 * Copy Kotlin files + Python runner into generated android/ project,
 * and patch MainApplication.kt to register the native module + start Python.
 */
function withFiles(config) {
  return withDangerousMod(config, [
    'android',
    async (cfg) => {
      const androidRoot = cfg.modRequest.platformProjectRoot;
      const pkgName = cfg.android?.package || 'com.sizasutfu.sserver';
      const pkgDir = pkgName.replace(/\./g, path.sep);
      const javaDir = path.join(androidRoot, 'app', 'src', 'main', 'java', pkgDir);

      // Copy Kotlin bridge files
      fs.mkdirSync(javaDir, { recursive: true });
      for (const name of ['PythonServerModule.kt', 'PythonServerPackage.kt']) {
        fs.copyFileSync(
          path.join(KOTLIN_SRC, name),
          path.join(javaDir, name)
        );
      }

      // Copy Python runner stub
      const pyDir = path.join(androidRoot, 'app', 'src', 'main', 'python');
      fs.mkdirSync(pyDir, { recursive: true });
      fs.copyFileSync(
        path.join(PYTHON_SRC, 's_server_runner.py'),
        path.join(pyDir, 's_server_runner.py')
      );

      // Patch MainApplication.kt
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
  config = withAppGradle(config);
  config = withManifest(config);
  config = withFiles(config);
  return config;
};