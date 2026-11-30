#!/usr/bin/env node
// Patches the Expo-generated Android project for CI release builds:
//   - adds a `signingConfigs.release` block fed by Gradle properties
//   - makes `buildTypes.release` use it instead of the debug keystore
//   - limits reactNativeArchitectures to the phone ABIs
// Fails loudly when an anchor is missing, so a template change cannot silently
// produce a debug-signed or oversized APK.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REQUIRED_PROPERTIES = [
  'OPENTAXIRJ_RELEASE_STORE_FILE',
  'OPENTAXIRJ_RELEASE_STORE_PASSWORD',
  'OPENTAXIRJ_RELEASE_KEY_ALIAS',
];

const root = process.cwd();
const gradlePath = path.join(root, 'android', 'app', 'build.gradle');
const androidPropertiesPath = path.join(root, 'android', 'gradle.properties');
const gradlePropertiesPath = path.join(os.homedir(), '.gradle', 'gradle.properties');

function fail(message) {
  console.error(`ci-patch-android: ${message}`);
  process.exit(1);
}

function findBlockEnd(text, openBraceIndex) {
  let depth = 0;
  let index = openBraceIndex;

  while (index < text.length) {
    const char = text[index];

    if (char === '"' || char === "'") {
      const quote = char;
      index += 1;
      while (index < text.length && text[index] !== quote) {
        index += text[index] === '\\' ? 2 : 1;
      }
      index += 1;
      continue;
    }

    if (char === '/' && text[index + 1] === '/') {
      const nextLine = text.indexOf('\n', index);
      if (nextLine === -1) return -1;
      index = nextLine;
      continue;
    }

    if (char === '/' && text[index + 1] === '*') {
      const commentEnd = text.indexOf('*/', index + 2);
      if (commentEnd === -1) return -1;
      index = commentEnd + 2;
      continue;
    }

    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }

    index += 1;
  }

  return -1;
}

function findBlock(text, pattern, label) {
  const match = pattern.exec(text);
  if (!match) fail(`could not find ${label} in android/app/build.gradle`);

  const open = text.indexOf('{', match.index);
  const close = findBlockEnd(text, open);
  if (close === -1) fail(`could not parse the ${label} block in android/app/build.gradle`);

  return { open, close, body: text.slice(open + 1, close) };
}

function releaseBlock(body) {
  const match = /release\s*\{/.exec(body);
  if (!match) return null;

  const open = match.index + match[0].lastIndexOf('{');
  const close = findBlockEnd(body, open);
  if (close === -1) fail('could not parse the buildTypes.release block');

  return { open, close, body: body.slice(open + 1, close) };
}

if (!fs.existsSync(gradlePath)) {
  fail('android/app/build.gradle is missing; run `pnpm android:prebuild` first');
}

const gradleProperties = fs.existsSync(gradlePropertiesPath)
  ? fs.readFileSync(gradlePropertiesPath, 'utf8')
  : '';

for (const name of REQUIRED_PROPERTIES) {
  if (!new RegExp(`^${name}=.+$`, 'm').test(gradleProperties)) {
    fail(`${name} is missing from ${gradlePropertiesPath}`);
  }
}

let gradle = fs.readFileSync(gradlePath, 'utf8');

const buildTypes = findBlock(gradle, /buildTypes\s*\{/, 'buildTypes');
const buildTypesRelease = releaseBlock(buildTypes.body);
if (!buildTypesRelease) fail('could not find the buildTypes.release block');

if (!/signingConfig\s+signingConfigs\.release/.test(buildTypesRelease.body)) {
  if (!/signingConfig\s+signingConfigs\.debug/.test(buildTypesRelease.body)) {
    fail('buildTypes.release has no signingConfig to replace');
  }

  const patchedRelease = buildTypesRelease.body.replace(
    /signingConfig\s+signingConfigs\.debug/,
    'signingConfig signingConfigs.release',
  );
  const releaseOpen = buildTypes.open + 1 + buildTypesRelease.open;

  gradle =
    gradle.slice(0, releaseOpen + 1) + patchedRelease + gradle.slice(releaseOpen + 1 + buildTypesRelease.body.length);
}

const signingConfigs = findBlock(gradle, /signingConfigs\s*\{/, 'signingConfigs');

if (!signingConfigs.body.includes('OPENTAXIRJ_RELEASE_STORE_FILE')) {
  const debugMatch = /debug\s*\{/.exec(signingConfigs.body);
  if (!debugMatch) fail('could not find the signingConfigs.debug block');

  const debugOpen = signingConfigs.open + 1 + debugMatch.index + debugMatch[0].lastIndexOf('{');
  const debugClose = findBlockEnd(gradle, debugOpen);
  if (debugClose === -1) fail('could not parse the signingConfigs.debug block');

  const releaseSigningConfig = [
    '',
    '',
    '        release {',
    "            storeFile file(findProperty('OPENTAXIRJ_RELEASE_STORE_FILE'))",
    "            storePassword findProperty('OPENTAXIRJ_RELEASE_STORE_PASSWORD')",
    "            keyAlias findProperty('OPENTAXIRJ_RELEASE_KEY_ALIAS')",
    "            keyPassword findProperty('OPENTAXIRJ_RELEASE_STORE_PASSWORD')",
    '        }',
  ].join('\n');

  gradle = gradle.slice(0, debugClose + 1) + releaseSigningConfig + gradle.slice(debugClose + 1);
}

const finalRelease = releaseBlock(findBlock(gradle, /buildTypes\s*\{/, 'buildTypes').body);
if (!finalRelease) fail('the buildTypes.release block disappeared while patching');
if (!/signingConfig\s+signingConfigs\.release/.test(finalRelease.body)) {
  fail('buildTypes.release does not use signingConfigs.release after patching');
}
if (/signingConfig\s+signingConfigs\.debug/.test(finalRelease.body)) {
  fail('buildTypes.release still uses signingConfigs.debug after patching');
}
if (!findBlock(gradle, /signingConfigs\s*\{/, 'signingConfigs').body.includes('OPENTAXIRJ_RELEASE_STORE_FILE')) {
  fail('signingConfigs.release was not added');
}

fs.writeFileSync(gradlePath, gradle);
console.log('ci-patch-android: release signing applied to android/app/build.gradle');

const architectures = (process.env.RN_ARCHITECTURES ?? 'armeabi-v7a,arm64-v8a').trim();
if (!/^[a-z0-9_-]+(,[a-z0-9_-]+)*$/.test(architectures)) {
  fail(`invalid RN_ARCHITECTURES value: ${architectures}`);
}

const androidProperties = fs.readFileSync(androidPropertiesPath, 'utf8');
if (!/^reactNativeArchitectures=.*$/m.test(androidProperties)) {
  fail('reactNativeArchitectures is missing from android/gradle.properties');
}

const patchedProperties = androidProperties.replace(
  /^reactNativeArchitectures=.*$/m,
  `reactNativeArchitectures=${architectures}`,
);
if (!patchedProperties.includes(`reactNativeArchitectures=${architectures}`)) {
  fail('could not restrict reactNativeArchitectures');
}

fs.writeFileSync(androidPropertiesPath, patchedProperties);
console.log(`ci-patch-android: reactNativeArchitectures=${architectures}`);
