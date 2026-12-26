#!/usr/bin/env node
/**
 * Patches the Tauri 2 generated Android project (src-tauri/gen/android) with:
 * - Native Kotlin ForegroundService (ArmaBackgroundService.kt) for 24/7 background monitoring
 * - Native Android Notification Channels + Heads-Up shade notifications + Waveform Vibration Engine
 * - MainActivity JavascriptInterface bridge (window.ArmaAndroidNative)
 * - Required AndroidManifest.xml permissions, service & boot receiver declarations
 */
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const androidAppMain = path.join(repoRoot, 'src-tauri', 'gen', 'android', 'app', 'src', 'main');
const manifestPath = path.join(androidAppMain, 'AndroidManifest.xml');
const nativeKotlinSrc = path.join(repoRoot, 'src-tauri', 'android-native');
const targetKotlinDir = path.join(androidAppMain, 'java', 'com', 'armacommander', 'client');

if (!fs.existsSync(manifestPath)) {
  console.error(`[patch-android-native] ERROR: AndroidManifest.xml not found at ${manifestPath}`);
  process.exit(1);
}

if (!fs.existsSync(nativeKotlinSrc)) {
  console.error(`[patch-android-native] ERROR: Native Kotlin source dir not found at ${nativeKotlinSrc}`);
  process.exit(1);
}

// 1. Copy native Kotlin files into generated package directory
fs.mkdirSync(targetKotlinDir, { recursive: true });
const ktFiles = fs.readdirSync(nativeKotlinSrc).filter((f) => f.endsWith('.kt'));
for (const file of ktFiles) {
  const src = path.join(nativeKotlinSrc, file);
  const dst = path.join(targetKotlinDir, file);
  fs.copyFileSync(src, dst);
  console.log(`[patch-android-native] Installed Kotlin file: ${file}`);
}

// 2. Create res/xml/network_security_config.xml to guarantee cleartext HTTP (http://<ip>:3000) on Android 9-16
const xmlDir = path.join(androidAppMain, 'res', 'xml');
fs.mkdirSync(xmlDir, { recursive: true });
const netSecPath = path.join(xmlDir, 'network_security_config.xml');
fs.writeFileSync(
  netSecPath,
  `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
            <certificates src="system" />
            <certificates src="user" />
        </trust-anchors>
    </base-config>
</network-security-config>
`,
  'utf8'
);
console.log(`[patch-android-native] Wrote ${netSecPath}`);

// 3. Patch AndroidManifest.xml
let manifest = fs.readFileSync(manifestPath, 'utf8');

const requiredPermissions = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.VIBRATE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
  'android.permission.WAKE_LOCK',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  'android.permission.RECEIVE_BOOT_COMPLETED',
];

const permLinesToAdd = requiredPermissions
  .filter((perm) => !manifest.includes(perm))
  .map((perm) => `    <uses-permission android:name="${perm}" />`);

if (permLinesToAdd.length > 0) {
  manifest = manifest.replace(
    /<application\b/,
    `${permLinesToAdd.join('\n')}\n\n    <application`
  );
  console.log(`[patch-android-native] Added ${permLinesToAdd.length} permissions to AndroidManifest.xml`);
}

// CRITICAL: Tauri 2 generates android:usesCleartextTraffic="${usesCleartextTraffic}" which resolves to "false" in release!
// Always force it to literal "true" AND attach @xml/network_security_config.
if (/android:usesCleartextTraffic\s*=\s*"[^"]*"/.test(manifest)) {
  manifest = manifest.replace(
    /android:usesCleartextTraffic\s*=\s*"[^"]*"/g,
    'android:usesCleartextTraffic="true"'
  );
  console.log('[patch-android-native] Forced existing android:usesCleartextTraffic="true" (replaced placeholder)');
} else {
  manifest = manifest.replace(
    /<application\b/,
    '<application android:usesCleartextTraffic="true"'
  );
  console.log('[patch-android-native] Added android:usesCleartextTraffic="true"');
}

if (!manifest.includes('android:networkSecurityConfig')) {
  manifest = manifest.replace(
    /<application\b/,
    '<application android:networkSecurityConfig="@xml/network_security_config"'
  );
  console.log('[patch-android-native] Attached android:networkSecurityConfig="@xml/network_security_config"');
}

// Also patch build.gradle.kts manifestPlaceholders["usesCleartextTraffic"] if present
const gradlePath = path.join(repoRoot, 'src-tauri', 'gen', 'android', 'app', 'build.gradle.kts');
if (fs.existsSync(gradlePath)) {
  let gradleText = fs.readFileSync(gradlePath, 'utf8');
  if (gradleText.includes('usesCleartextTraffic')) {
    const updatedGradle = gradleText.replace(
      /(manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*)"false"/g,
      '$1"true"'
    );
    if (updatedGradle !== gradleText) {
      fs.writeFileSync(gradlePath, updatedGradle, 'utf8');
      console.log('[patch-android-native] Patched build.gradle.kts usesCleartextTraffic="true" for release');
    }
  }
}

const componentsToInsert = [];
if (!manifest.includes('ArmaBackgroundService')) {
  componentsToInsert.push(
    `        <service\n` +
      `            android:name=".ArmaBackgroundService"\n` +
      `            android:enabled="true"\n` +
      `            android:exported="false"\n` +
      `            android:foregroundServiceType="dataSync" />`
  );
}
if (!manifest.includes('ArmaBootReceiver')) {
  componentsToInsert.push(
    `        <receiver\n` +
      `            android:name=".ArmaBootReceiver"\n` +
      `            android:enabled="true"\n` +
      `            android:exported="false">\n` +
      `            <intent-filter>\n` +
      `                <action android:name="android.intent.action.BOOT_COMPLETED" />\n` +
      `            </intent-filter>\n` +
      `        </receiver>`
  );
}

if (componentsToInsert.length > 0) {
  manifest = manifest.replace(
    /<\/application>/,
    `${componentsToInsert.join('\n')}\n    </application>`
  );
  console.log('[patch-android-native] Registered ArmaBackgroundService & ArmaBootReceiver in AndroidManifest.xml');
}

fs.writeFileSync(manifestPath, manifest, 'utf8');
console.log('[patch-android-native] AndroidManifest.xml patched successfully:');
console.log(manifest);

// 3. Patch ProGuard / R8 rules so release APK NEVER strips @JavascriptInterface or Service classes
const proguardPath = path.join(repoRoot, 'src-tauri', 'gen', 'android', 'app', 'proguard-rules.pro');
const proguardMarker = '# --- Arma Commander Native Bridge Keep Rules ---';
const keepRules = `
${proguardMarker}
-keepattributes *Annotation*,JavascriptInterface,InnerClasses,EnclosingMethod
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.armacommander.client.ArmaAndroidBridge { *; }
-keep class com.armacommander.client.ArmaBackgroundService { *; }
-keep class com.armacommander.client.ArmaBootReceiver { *; }
-keep class com.armacommander.client.ArmaNotificationHelper { *; }
-keep class com.armacommander.client.ArmaNativeConfig { *; }
-keep class com.armacommander.client.ArmaAppState { *; }
-keep class com.armacommander.client.MainActivity { *; }
`;
let existingProguard = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : '';
if (!existingProguard.includes(proguardMarker)) {
  fs.writeFileSync(proguardPath, existingProguard.trimEnd() + '\n' + keepRules, 'utf8');
  console.log(`[patch-android-native] Appended ProGuard/R8 keep rules to ${proguardPath}`);
} else {
  console.log('[patch-android-native] ProGuard/R8 keep rules already present');
}
