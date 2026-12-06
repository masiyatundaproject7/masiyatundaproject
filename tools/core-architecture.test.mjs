// Tests for the rebuilt MilkyWay core: the single-request feed API and the non-blocking app shell.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import feed from '../api/milkyway-feed.js';
import liveRoom from '../api/milkyway-live-room.js';
import callApi from '../api/milkyway-call.js';
import livekitToken from '../api/milkyway-livekit-token.js';
import { runApi } from '../api/_lib/fetch-adapter.js';
import { loadLiveSettingsState } from '../api/_lib/live-policy.js';
import { accessToken, closeRoom, livekitConfigurationError, livekitConfigured, livekitUrl, livekitUsable, SCREEN_SHARE } from '../api/_lib/livekit.js';
import { postShareResponse } from '../api/_lib/post-share.js';
import { assertRoomAccess } from '../milkyway/app/core/livekit-access.js';
import { identifyMediaFile, mediaInfo, openFilePicker } from '../milkyway/app/core/media-files.js';
import { checkDeployment } from '../milkyway/app/core/update-check.js';
import { loadPublicPosts, portfolioMediaUrl, publicPostMatchesProfile } from '../milkyway/app/data/public-posts.js';
import { calculateCropSourceRect } from '../milkyway/app/ui/profile-crop-math.js';
import { extraLocales } from '../milkyway/app/core/locales.js';

const A = '11111111-1111-4111-8111-111111111111'; // public author
const B = '22222222-2222-4222-8222-222222222222'; // private author
const P = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;

test('complete supplemental locale catalogs contain every English translation key', () => {
  const source = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  const start = source.search(/^  en: \{$/m);
  assert.notEqual(start, -1);
  let depth = 1;
  let index = source.indexOf('{', start) + 1;
  const englishKeys = new Set();
  const englishValues = new Map();
  while (index < source.length && depth > 0) {
    const character = source[index];
    if (character === "'" || character === '"' || character === '`') {
      const quote = character;
      index++;
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue; }
        if (source[index++] === quote) break;
      }
      continue;
    }
    if (source.startsWith('//', index)) {
      const newline = source.indexOf('\n', index + 2);
      index = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (depth === 1 && /[A-Za-z_$]/.test(character)) {
      const match = /^[A-Za-z_$][\w$]*/.exec(source.slice(index));
      const key = match[0];
      let next = index + key.length;
      while (/\s/.test(source[next] || '')) next++;
      if (source[next] === ':') {
        next++;
        while (/\s/.test(source[next] || '')) next++;
        if (source[next] === "'") {
          englishKeys.add(key);
          let end = next + 1;
          while (end < source.length) {
            if (source[end] === '\\') { end += 2; continue; }
            if (source[end++] === "'") break;
          }
          englishValues.set(key, source.slice(next + 1, end - 1));
        }
      }
      index += key.length;
      continue;
    }
    if (character === '{') depth++;
    else if (character === '}') depth--;
    index++;
  }
  assert.equal(englishKeys.size, 942);
  const tokens = value => ({
    placeholders: value.match(/\{\{[^{}]+\}\}|\{[^{}]+\}/g)?.sort() || [],
    tags: value.match(/<\/?[a-z][^>]*>/gi)?.sort() || [],
  });
  for (const code of ['fr', 'es', 'ar']) {
    const keys = Object.keys(extraLocales[code]);
    assert.equal(keys.length, englishKeys.size, `${code} key count`);
    assert.deepEqual([...keys].sort(), [...englishKeys].sort(), `${code} key set`);
    for (const [key, value] of Object.entries(extraLocales[code])) {
      assert.equal(typeof value, 'string', `${code}.${key} must be a string`);
      assert.notEqual(value.trim(), '', `${code}.${key} must not be empty`);
      assert.deepEqual(tokens(value), tokens(englishValues.get(key)), `${code}.${key} placeholders and HTML tags`);
    }
  }
});

test('LIVE entry opens the feed and owned broadcasts restore host mode', () => {
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const liveData = readFileSync(new URL('../milkyway/app/data/live.js', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  assert.match(main, /target\.id === 'liveEntry'\) \{ showLive\(\); return; \}/);
  assert.match(liveData, /export const liveOwnerId = row => String\(row\?\.host_id \|\| row\?\.created_by/);
  assert.match(liveView, /list\.find\(live => isOwnedLive\(live, auth\.userId\)\)/);
  assert.match(liveView, /this\.activeBroadcast\.restore\(\)/);
  assert.match(liveView, /new LiveSession\(live, \{ host: true, mode \}\)/);
  assert.match(liveView, /class: 'icon-btn live-sound-toggle'/);
  assert.match(liveView, /publicEntry = stage === 'audience' && session\.settings\.admission === 'open'/);
});

test('people search prioritizes new profiles, separates unique handles from names, and excludes contact details', () => {
  const search = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const profiles = readFileSync(new URL('../milkyway/app/data/profiles.js', import.meta.url), 'utf8');
  const usernames = readFileSync(new URL('../milkyway/app/data/usernames.js', import.meta.url), 'utf8');
  const auth = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  assert.match(search, /from\('mw_profiles'\)\.select\('id,display_name,username,avatar_url,bio'\)/);
  assert.match(search, /username\.ilike\.\$\{pattern\},display_name\.ilike\.\$\{pattern\}/);
  assert.match(search, /order\('created_at', \{ ascending: false \}\)\.limit\(100\)/);
  assert.match(search, /containsPrivateContact\(rawQuery\)/);
  assert.match(search, /name: safePublicText\(row\.full_name \|\| row\.display_name\)/);
  assert.match(search, /username: safePublicText\(row\.username\)/);
  assert.match(search, /profiles\.matching\(q\)/);
  assert.match(search, /profiles\.prime\(rows \|\| \[\]\)/);
  assert.doesNotMatch(search, /select\(['"][^'"]*(?:email|phone)/i);
  assert.match(usernames, /PHONE_PATTERN/);
  assert.match(usernames, /safePublicText\(value\)/);
  assert.match(profiles, /matching\(query\)/);
  assert.match(profiles, /normalize\(saved\)/);
  assert.match(profiles, /if \(!row \|\| row\.id == null\) return null/);
  assert.match(profiles, /private: incoming\.private == null \? before\?\.private \?\? null : incoming\.private/);
  assert.match(profiles, /avatar: hasAvatar \|\| before\?\.avatar \|\| incoming\.avatar/);
  assert.match(usernames, /requestedDisplayName = ''/);
  assert.match(usernames, /safePublicText\(requestedDisplayName\)/);
  assert.match(usernames, /usernameAvailable\(sb, requested, excludeId\)/);
  assert.doesNotMatch(usernames, /usernameAvailable\(sb,\s*displayName/);
  assert.match(auth, /requestedDisplayName: displayName\.value/);
  assert.match(auth, /full_name: identity\.displayName/);
  assert.match(auth, /sb\.from\('mw_profiles'\)\.upsert/);
  assert.match(auth, /profiles\.update\(profile\)/);
});

test('sign-in keeps stored sessions, bypasses cached Supabase responses, and distinguishes service errors from offline', () => {
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const auth = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  const cache = readFileSync(new URL('../sw-cache.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(net, /global:\s*\{\s*fetch:\s*supabaseFetch\s*\}/);
  assert.match(net, /fetch\(input, \{ \.\.\.init, cache: 'no-store' \}\)/);
  assert.match(net, /let online = navigator\.onLine !== false/);
  assert.match(net, /if \(!next && navigator\.onLine !== false\) return/);
  assert.match(net, /isOnline = \(\) => navigator\.onLine !== false/);
  assert.match(net, /const isConnectivityError = error => error\?\.name !== 'TimeoutError' && error\?\.name !== 'AbortError'/);
  assert.match(net, /if \(isConnectivityError\(error\)\) setOnline\(false\);[\s\S]*throw error;/);
  assert.doesNotMatch(net, /t\(timedOut \? 'requestTimeout' : 'connectionLost'\)/);
  assert.match(net, /if \(next \|\| event !== 'INITIAL_SESSION' \|\| !session\) updateSession\(next, event\)/);
  assert.match(net, /updateSession\(data\?\.session \|\| null, 'GET_SESSION'\)/);
  assert.match(net, /storage: window\.localStorage/);
  assert.match(net, /detectSessionInUrl: true/);
  assert.match(net, /createdClient\.auth\.getSession\(\)/);
  assert.match(net, /exchangeCodeForSession/);
  assert.match(net, /Google OAuth starting/);
  assert.match(net, /new URL\('\/milkyway\/', location\.origin\)\.href/);
  assert.match(net, /result\.error\.status === 400 && \/invalid\.\?grant\|refresh token\/i/);
  assert.doesNotMatch(auth, /Check your internet and try again/);
  assert.doesNotMatch(auth, /The sign-in service is temporarily unavailable/);
  assert.match(cache, /request\.headers\.has\('apikey'\)/);
  assert.match(cache, /const supabaseServiceRequest = address\.hostname\.endsWith\('\.supabase\.co'\)/);
  assert.match(cache, /SUPABASE_SDK\.test\(address\.pathname\)\) event\.respondWith\(freshAsset\(event, cdn\)\)/);
  assert.match(worker, /milkyway-v260-live-settings-video-publish/);
  assert.match(worker, /fetch\(event\.request, \{ cache: 'no-cache' \}\)/);
});

test('device tiers and responsive shells cover phone, tablet, and desktop layouts', () => {
  const device = readFileSync(new URL('../milkyway/app/core/device.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(device, /width < 720/);
  assert.match(device, /width < 1100/);
  assert.match(device, /touch && !finePointer\.matches && width < 1280/);
  assert.match(device, /orientationchange/);
  assert.match(device, /root\.dataset\.device = next\.tier/);
  assert.match(device, /device-tablet/);
  assert.match(html, /class="desktop-context"/);
  assert.match(html, /data-nav="explore"/);
  assert.match(styles, /html\[data-device="tablet"\]\[data-orientation="portrait"\]/);
  assert.match(styles, /html\[data-device="tablet"\]\[data-orientation="landscape"\]/);
  assert.match(styles, /html\[data-device="tablet"\] \.sheet-layer \.sheet:not\(\.profile-sheet-fullscreen\)/);
  assert.match(styles, /html\[data-device="desktop"\] \.bottombar/);
  assert.match(styles, /html\[data-device="desktop"\] \.call-local/);
  assert.match(worker, /milkyway-v260-live-settings-video-publish/);
  assert.match(worker, /app\/app\.css\?v=39/);
});

test('Orbit video sound defaults to on and the processing logo stays in normal layout flow', () => {
  const playback = readFileSync(new URL('../milkyway/app/ui/playback.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const dom = readFileSync(new URL('../milkyway/app/ui/dom.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  assert.match(playback, /this\.muted = false/);
  assert.match(playback, /error\?\.name === 'NotAllowedError' && !video\.muted[\s\S]*this\.setMuted\(true\)[\s\S]*video\.play\(\)\.catch/);
  assert.match(feed, /playback\.setMuted\(!playback\.muted\)/);
  assert.match(feed, /if \(playback\.muted\) \{ playback\.setMuted\(false\); if \(video\.paused\) playback\.toggle\(video\); return; \}/);
  assert.match(dom, /h\('div', \{ class: 'mw-wait-brand' \}, brandMark\('wait'\)\)/);
  assert.doesNotMatch(dom, /brandMark\('wait'\), h\('strong', \{\}, 'MilkyWay'\)/);
  assert.match(styles, /\.mw-wait-overlay \{[^}]*isolation: isolate[^}]*overflow-y: auto/);
  assert.match(styles, /\.mw-wait-card \{[^}]*position: relative; z-index: 1/);
  assert.match(styles, /\.mw-wait-brand \.mw-mark--wait \{[^}]*position: relative;[^}]*inset: auto/);
});

test('Android Google OAuth uses an in-app Custom Tab and returns through the deep link', () => {
  const manifest = readFileSync(new URL('../android/capacitor/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  const plugin = readFileSync(new URL('../android/capacitor/app/src/main/java/com/masiyatunda/milkyway/MilkyWayNativePlugin.java', import.meta.url), 'utf8');
  const activity = readFileSync(new URL('../android/capacitor/app/src/main/java/com/masiyatunda/milkyway/MainActivity.java', import.meta.url), 'utf8');
  const nativePlugin = readFileSync(new URL('../android/native-src/com/masiyatunda/milkyway/MilkyWayNativePlugin.java', import.meta.url), 'utf8');
  const nativeActivity = readFileSync(new URL('../android/native-src/com/masiyatunda/milkyway/MainActivity.java', import.meta.url), 'utf8');
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const authSheet = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  const gradle = readFileSync(new URL('../android/capacitor/app/build.gradle', import.meta.url), 'utf8');
  const prepare = readFileSync(new URL('../tools/prepare-capacitor-android.mjs', import.meta.url), 'utf8');
  const authConfig = readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  assert.match(manifest, /android:scheme="com\.masiyatunda\.milkyway"[\s\S]*android:host="auth"[\s\S]*android:path="\/callback"/);
  assert.match(manifest, /android\.support\.customtabs\.action\.CustomTabsService/);
  assert.match(plugin, /getOAuthCallback/);
  assert.match(plugin, /openGoogleAuthTab/);
  assert.match(plugin, /CustomTabsClient\.getPackageName/);
  assert.match(plugin, /CustomTabsIntent/);
  assert.match(plugin, /isGoogleAuthorizationUrl/);
  assert.doesNotMatch(plugin, /Intent\.ACTION_VIEW|openExternal/);
  assert.match(activity, /window\.__handleNativeAuthCallback/);
  assert.match(activity, /takeOAuthCallback/);
  assert.match(net, /globalThis\.__handleNativeAuthCallback = receiveNativeOAuthCallback/);
  assert.match(net, /bridge\.openGoogleAuthTab/);
  assert.match(net, /skipBrowserRedirect: true/);
  assert.match(net, /exchangeCodeForSession/);
  assert.match(authSheet, /await beginGoogleOAuth\(\)/);
  assert.match(gradle, /androidx\.browser:browser:1\.8\.0/);
  assert.match(prepare, /androidx\.browser:browser:1\.8\.0/);
  assert.match(prepare, /android\.support\.customtabs\.action\.CustomTabsService/);
  assert.equal(plugin, nativePlugin);
  assert.equal(activity, nativeActivity);
  assert.match(authConfig, /com\.masiyatunda\.milkyway:\/\/auth\/callback/);
  assert.doesNotMatch(activity, /localStorage|clearCache|clearHistory/);
});

test('Android media downloads save to public Downloads and expose completion progress', () => {
  const manifest = readFileSync(new URL('../android/capacitor/app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  const plugin = readFileSync(new URL('../android/capacitor/app/src/main/java/com/masiyatunda/milkyway/MilkyWayNativePlugin.java', import.meta.url), 'utf8');
  const nativePlugin = readFileSync(new URL('../android/native-src/com/masiyatunda/milkyway/MilkyWayNativePlugin.java', import.meta.url), 'utf8');
  const prepare = readFileSync(new URL('../tools/prepare-capacitor-android.mjs', import.meta.url), 'utf8');
  assert.match(plugin, /enqueueMediaDownload/);
  assert.match(plugin, /DownloadManager\.Request\.VISIBILITY_VISIBLE_NOTIFY_COMPLETED/);
  assert.match(plugin, /setDestinationInExternalPublicDir\(Environment\.DIRECTORY_DOWNLOADS, filename\)/);
  assert.match(plugin, /getMediaDownloadStatus/);
  assert.match(plugin, /allowScanningByMediaScanner/);
  assert.match(manifest, /android\.permission\.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28"/);
  assert.match(prepare, /WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28"/);
  assert.equal(plugin, nativePlugin);
});

test('all Supabase browser clients use the same persistent auth storage settings', () => {
  const paths = [
    '../index.html',
    '../admin.html',
    '../milkyway/moderation.html',
    '../sanaa.html',
    '../media.html',
    '../careers.html',
  ];
  for (const path of paths) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /createClient\([\s\S]*?auth:\s*\{[^}]*persistSession:\s*true[^}]*autoRefreshToken:\s*true[^}]*detectSessionInUrl:\s*true[^}]*storage:\s*window\.localStorage/);
  }
});

test('email confirmation opens instructions and password recovery opens an in-app form', () => {
  const auth = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  const emailSheet = readFileSync(new URL('../milkyway/app/ui/email-action-sheet.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../milkyway/app/ui/settings-view.js', import.meta.url), 'utf8');
  const passwordSheet = readFileSync(new URL('../milkyway/app/ui/password-sheet.js', import.meta.url), 'utf8');
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const strings = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const admin = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  assert.match(auth, /class: 'auth-message auth-confirmation-notice', type: 'button', hidden: true/);
  assert.match(auth, /confirmationNotice\.addEventListener\('click', \(\) => \{[\s\S]*emailActionSheet\.open/);
  assert.match(auth, /emailActionSheet\.open\(\{ email: submittedEmail, kind: 'confirm' \}\)/);
  assert.match(auth, /if \(mode === 'signup' && !data\.session\) \{[\s\S]*emailActionSheet\.open\(\{ email: submittedEmail, kind: 'confirm' \}\)/);
  assert.doesNotMatch(auth, /emailActionKind/);
  assert.match(auth, /resetPasswordForEmail\(submittedEmail,[\s\S]*passwordRecoveryRedirectTo\(\)/);
  assert.match(auth, /signInWithOtp\(\{[\s\S]*emailRedirectTo: authCallbackRedirectTo\(\), shouldCreateUser: false/);
  assert.match(auth, /emailActionSheet\.open\(\{ email: submittedEmail, kind: 'magic' \}\)/);
  assert.match(emailSheet, /magicLinkTitle/);
  assert.match(settings, /emailRedirectTo: authCallbackRedirectTo\(\)/);
  assert.match(admin, /milkyway\/\?flow=recovery/);
  assert.match(auth, /passwordRecoverySent/);
  assert.doesNotMatch(auth, /emailActionSheet\.open\(\{ email: submittedEmail, kind: 'reset' \}\)/);
  assert.match(auth, /confirmationNotice\.hidden = false/);
  assert.match(emailSheet, /https:\/\/mail\.google\.com\/mail\/u\/0\//);
  assert.match(emailSheet, /mailto:\$\{recipient\}\?subject=/);
  assert.match(emailSheet, /onclick: \(\) => this\.sheet\.close\(\)/);
  assert.match(settings, /openPasswordSheet\(\)/);
  assert.doesNotMatch(settings, /resetPasswordForEmail/);
  assert.match(settings, /emailActionSheet\.open\(\{ email, kind: 'change' \}\)/);
  assert.match(passwordSheet, /sb\.auth\.updateUser\(\{ password: this\.password\.value \}\)/);
  assert.match(passwordSheet, /this\.password\.value\.length < 8/);
  assert.match(passwordSheet, /this\.password\.value !== this\.confirmation\.value/);
  assert.match(passwordSheet, /passwordUpdateFailed/);
  assert.match(passwordSheet, /novalidate: true/);
  assert.match(net, /mw:password-recovery/);
  assert.match(net, /flow=recovery/);
  assert.match(strings, /emailSignInLink: 'Email me a sign-in link'/);
  assert.match(strings, /emailSignInLink: 'Nitumie kiungo cha kuingia kwa barua pepe'/);
  assert.match(readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8'), /app\/ui\/password-sheet\.js/);
  assert.match(strings, /confirmEmailInstructions: 'We sent a confirmation link/);
  assert.match(strings, /resetEmailInstructions: 'We sent a password reset link/);
  assert.match(strings, /notNow: 'Not now'/);
  assert.match(strings, /notNow: 'Si sasa'/);
  assert.match(strings, /confirmEmailFallback: 'If nothing opens, check your inbox/);
  assert.match(strings, /passwordRecoveryReady: 'Choose a new password/);
  assert.match(strings, /passwordRecoveryReady: 'Weka nenosiri jipya/);
  assert.match(styles, /\.auth-confirmation-notice \{[^}]*cursor: pointer/);
  assert.match(styles, /\.auth-confirmation-actions \{ display: grid/);
  assert.match(styles, /\.password-sheet-actions \{ display: grid/);
  assert.match(styles, /env\(safe-area-inset-bottom/);
});

test('post deletion exposes database errors, retries audience loading, and updates cached profile pages', () => {
  const feed = readFileSync(new URL('../milkyway/app/data/feed.js', import.meta.url), 'utf8');
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const studio = readFileSync(new URL('../milkyway/app/ui/studio-view.js', import.meta.url), 'utf8');
  const gallery = readFileSync(new URL('../api/milkyway-gallery.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261218_milkyway_post_delete_profile_search.sql', import.meta.url), 'utf8');
  assert.match(feed, /post deletion failed\.[\s\S]*code: error\.code[\s\S]*details: error\.details/);
  assert.match(feed, /select\('id,author_id'\)\.eq\('id', postId\)\.maybeSingle\(\)/);
  assert.match(feed, /databaseAuthorId !== String\(userId\)/);
  assert.match(feed, /delete matched no row after a successful ownership preflight/);
  assert.match(feed, /const pruneStalePost = postId => \{[\s\S]*bus\.emit\('post-cache-pruned'/);
  assert.match(feed, /feeds\.forEach\(\(\{ source \}\) => source\.refresh\(\)\.catch/);
  assert.doesNotMatch(feed, /action=post&id=\$\{encodeURIComponent\(post\.id\)\}[\s\S]{0,180}\.catch\(\(\) => \{\}\)/);
  assert.match(profile, /message\.textContent = profileText\(error\?\.message\)\.slice\(0, 300\)/);
  assert.match(profile, /postAuthorId: post\?\.author_id[\s\S]*profileId: this\.id[\s\S]*sessionUserId: auth\.userId/);
  assert.match(profile, /bus\.on\('post-cache-pruned', pruneProfilePostSources\)/);
  assert.match(profile, /if \(error\?\.stale\) \{\s*this\.#removed\(post\)/);
  assert.match(viewer, /if \(error\?\.stale\)[\s\S]*onDeleted\?\.\(post, \{ stale: true \}\)[\s\S]*this\.posts\.splice/);
  assert.match(studio, /if \(error\?\.stale\) \{[\s\S]*this\.#load\('content', content\)/);
  assert.match(profile, /const loadAudience = async \(\) => \{[\s\S]*visibility\.textContent = t\('retry'\);[\s\S]*visibility\.disabled = false/);
  assert.match(profile, /if \(!audienceKnown\) \{\s*await loadAudience\(\)/);
  assert.match(profile, /source\.mutate\(\{[\s\S]*data,[\s\S]*count: Math\.max\(0, value\.count - 1\)/);
  assert.match(gallery, /if \(!response\.ok\) throw new ApiError\(502, `Storage cleanup failed/);
  assert.match(migration, /grant select, delete on table public\.mw_posts to authenticated/i);
  assert.match(migration, /mw_cleanup_post_children/);
});

test('people search queries public usernames and names with an optional full_name schema fallback', () => {
  const messages = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261218_milkyway_post_delete_profile_search.sql', import.meta.url), 'utf8');
  assert.match(messages, /const searchable = \['username', 'display_name', \.\.\.\(includeFullName \? \['full_name'\] : \[\]\)\]/);
  assert.match(messages, /const fullNameMissing = result\.error/);
  assert.match(messages, /if \(fullNameMissing\) result = await search\(false\)/);
  assert.match(messages, /person\.private !== true/);
  assert.match(migration, /grant select \(id, username, display_name, avatar_url\)/i);
  assert.match(migration, /mw_profiles_public_search/);
  assert.match(migration, /coalesce\(is_private, false\) = false/);
});

test('Orbit media rendering falls back to legacy post media fields', () => {
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  assert.match(feed, /const postMediaUrl = post => String\(post\?\.media\?\.url \|\| post\?\.media_url \|\| ''\)/);
  assert.match(feed, /const postPreviewUrl = post => String\(post\?\.media\?\.previewItems\?\.\[0\] \|\| post\?\.media_preview_items\?\.\[0\] \|\| postMediaUrl\(post\)\)/);
  assert.match(feed, /poster\(postMediaUrl\(post\), device\.mediaWidth\)/);
  assert.match(feed, /const preview = postPreviewUrl\(post\)/);
  assert.match(feed, /mediaKind\(post\) === 'video' \? postMediaUrl\(post\) : null/);
  assert.match(feed, /url: postMediaUrl\(post\)/);
});

test('direct-message delivery and read receipts update live and render compact ticks', () => {
  const messages = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const inbox = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  assert.match(messages, /export function markRead\(peer\)[\s\S]*method: 'PATCH', body: \{ read_at:/);
  assert.doesNotMatch(messages, /read_at: new Date\(\)\.toISOString\(\)[\s\S]{0,80}\.catch\(\(\) => \{\}\)/);
  assert.match(inbox, /onMessage\(event => this\.#live\(event\)\)/);
  assert.match(inbox, /markRead\(peer\)\.then/);
  assert.match(inbox, /const read = Boolean\(row\.read_at \|\| row\.seen_at \|\| \['read', 'seen'\]\.includes\(status\)\)/);
  assert.match(inbox, /const sent = !row\.pending && !row\.failed/);
  assert.match(inbox, /class: `msg-ticks\$\{read \? ' read' : ''\}`/);
  assert.match(inbox, /read \? '✓✓' : '✓'/);
  assert.match(styles, /\.msg-ticks\.read \{ color: #eab308/);
});

test('Orbit, Nova and Messages use account-scoped IndexedDB caches with bounded revalidation', () => {
  const store = readFileSync(new URL('../milkyway/app/core/store.js', import.meta.url), 'utf8');
  const sync = readFileSync(new URL('../milkyway/app/core/sync.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/data/feed.js', import.meta.url), 'utf8');
  const chats = readFileSync(new URL('../milkyway/app/data/chats.js', import.meta.url), 'utf8');
  const messages = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const profiles = readFileSync(new URL('../milkyway/app/data/profiles.js', import.meta.url), 'utf8');
  const profileView = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  assert.match(store, /indexedDB\.open\(DB_NAME, VERSION\)/);
  assert.match(sync, /export const scoped = key => `\$\{auth\.userId \|\| 'guest'\}:\$\{key\}`/);
  assert.match(sync, /if \(cached === undefined \|\| store\.age\(fullKey\(\)\) > maxAge\) api\.refresh\(\)/);
  assert.match(feed, /maxAge: 45_000/);
  assert.match(chats, /maxAge: 45_000/);
  assert.match(messages, /resource\(`messages:thread:\$\{peer\}`/);
  assert.match(messages, /maxAge: 30_000/);
  assert.match(messages, /filter\(row => !row\?\.pending && !row\?\.failed\)/);
  assert.match(messages, /row\?\.view_once[\s\S]*body: '', media_url: '', media_type: '', media_metadata: \{\}/);
  assert.match(profiles, /const PROFILE_MAX_AGE = 5 \* 60 \* 1000/);
  assert.match(profiles, /const FOLLOWING_MAX_AGE = 60 \* 1000/);
  assert.match(profileView, /resource\(`nova:posts:\$\{identity\}:\$\{offset\}:/);
  assert.match(profileView, /maxAge: 30_000/);
});

test('Nova and profile taps route to an open profile sheet for IDs and handles', () => {
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const sheet = readFileSync(new URL('../milkyway/app/ui/sheet.js', import.meta.url), 'utf8');
  assert.match(main, /else if \(nav === 'me'\) openProfile\(\)/);
  assert.match(main, /async function openProfile\(/);
  assert.match(main, /stage = 'open-profile-view';\s*await view\.open\(profile, options\)/);
  assert.match(main, /error\?\.stack \|\| new Error\(\)\.stack/);
  assert.doesNotMatch(main, /profiles\.matching\(handle\)\.find/);
  assert.doesNotMatch(main, /\.eq\('username', handle\)\.maybeSingle\(\)/);
  assert.match(profile, /\.eq\('username', requestedUsername\)/);
  assert.match(profile, /profiles\.cached\(id\)/);
  assert.match(profile, /#renderFallback\(id, requestedUsername, cached, error\)/);
  assert.match(profile, /}, t\('online'\)\)\)\);/);
  assert.match(profile, /async open\(person = null, options = \{\}\)/);
  assert.match(profile, /Profile data or rendering failed; using available local data\./);
  assert.match(profile, /const rawId = candidate[\s\S]*: auth\.userId/);
  assert.match(profile, /if \(\(!profile\.data \|\| profile\.error\) && id && requestedUsername\)/);
  assert.match(profile, /cachedProfilePosts\(fallbackId, fallbackUsername\)/);
  assert.match(profile, /disabled: !profile\.id/);
  assert.match(main, /button\.dataset\.nav === 'me'/);
  assert.match(main, /shell\.dataset\.view = 'home'/);
  assert.doesNotMatch(main, /function setNav\(name\) \{[^}]*shell\.dataset\.view/);
  assert.match(main, /hasOpenSheet\(\) \|\| Boolean\(document\.querySelector\('\.pv-layer:not\(\[hidden\]\)'\)\)/);
  assert.match(feed, /if \(act === 'profile'\)[\s\S]*post\.profile_owner_id[\s\S]*post\.profile_username/);
  assert.match(feed, /mw:sheetchange/);
  assert.match(feed, /const retryable = kind === 'offline' \|\| kind === 'feedLoadFailed'/);
  assert.match(profile, /this\.hooks\.onOpen\?\.\(\)/);
  assert.match(profile, /this\.hooks\.onClose\?\.\(\)/);
  assert.match(main, /toast\(t\('profileOpenFailed'\)\)/);
  assert.doesNotMatch(main, /toast\(t\('connectionLost'\)\)/);
  assert.match(profile, /#showLoadError\(\)[\s\S]*t\('profileOpenFailed'\)/);
  assert.doesNotMatch(profile, /h\('p', \{\}, t\('connectionLost'\)\)/);
  assert.doesNotMatch(profile, /#showLoadError\(id\)/);
  assert.match(sheet, /dispatchEvent\(new Event\('mw:sheetchange'\)\)/);
});

test('signed-out sessions return to Orbit and block Nova and profile access', () => {
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../milkyway/app/ui/settings-view.js', import.meta.url), 'utf8');
  assert.match(net, /if \(next \|\| event !== 'INITIAL_SESSION' \|\| !session\) updateSession\(next, event\)/);
  assert.match(net, /updateSession\(data\?\.session \|\| null, 'GET_SESSION'\)/);
  assert.match(main, /async function openProfile\(person = null, options = \{\}\) \{\s*if \(!requireLogin\(\)\) return false;/);
  assert.match(main, /bus\.on\('auth', \(\) => \{\s*shell\.toggleAttribute\('data-signed-in', auth\.signedIn\(\)\);\s*if \(!auth\.signedIn\(\)\) \{[\s\S]*?showHome\(\);/);
  assert.match(main, /const closeMenu = novaMenu\.loaded\(\)[\s\S]*menu\.sheet\.close\(\)/);
  assert.match(profile, /async open\(person = null, options = \{\}\) \{\s*if \(!auth\.signedIn\(\)\) \{\s*this\.hooks\.requireLogin\?\.\(\);\s*return false;\s*\}/);
  assert.match(settings, /sb\.auth\.signOut\(\{ scope: 'local' \}\)/);
});

test('group management schema and UI implement guarded joins, invitations and co-admin tools', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261207_milkyway_dm_group_management.sql', import.meta.url), 'utf8');
  const reliabilityMigration = readFileSync(new URL('../supabase/migrations/20261219_milkyway_dm_privacy_calls_groups.sql', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/milkyway-groups.js', import.meta.url), 'utf8');
  const inbox = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../milkyway/app/ui/group-view.js', import.meta.url), 'utf8');
  const data = readFileSync(new URL('../milkyway/app/data/groups.js', import.meta.url), 'utf8');
  const longPress = readFileSync(new URL('../milkyway/app/ui/long-press.js', import.meta.url), 'utf8');
  const approvalMigration = readFileSync(new URL('../supabase/migrations/20261211_milkyway_group_approved_owner.sql', import.meta.url), 'utf8');
  const moderationMigration = readFileSync(new URL('../supabase/migrations/20261212_milkyway_group_message_moderation.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const bootstrap = readFileSync(new URL('../supabase/milkyway-new-project-bootstrap.sql', import.meta.url), 'utf8');
  assert.match(migration, /join_mode in \('open', 'request_approval', 'invite_only'\)/);
  assert.match(migration, /add column if not exists avatar_url text not null default ''/);
  assert.match(migration, /add column if not exists join_mode text not null default 'invite_only'/);
  assert.match(migration, /role in \('admin', 'co_admin', 'member'\)/);
  assert.match(migration, /members_can_invite/);
  assert.match(migration, /mw_group_join_request_decide/);
  assert.match(migration, /Only the group creator can change administrator roles/);
  assert.match(migration, /Only the group creator can remove an admin or co-admin/);
  assert.match(migration, /Only group members can invite people/);
  assert.match(migration, /mw_group_create_advanced\(\s*p_name, p_caption, p_description, '', 'invite_only'/);
  assert.match(migration, /join_status in \('active', 'invited'\)/);
  assert.match(api, /mw_group_create_advanced/);
  assert.match(api, /'decide-request'/);
  assert.match(api, /groupJoinMode/);
  assert.match(inbox, /discoverGroups/);
  assert.match(inbox, /joinAndOpenGroup/);
  assert.match(view, /makeCoAdmin/);
  assert.match(view, /this\.avatarUrl/);
  assert.match(view, /decideGroupRequest/);
  assert.match(view, /sendGroupMessage/);
  assert.match(data, /mw_dm_group_messages/);
  assert.match(api, /missingGroupColumn/);
  assert.match(api, /\['id', 'name', \.\.\.optionalColumns, 'created_at'\]/);
  assert.match(api, /optionalColumns\.delete\(missing\)/);
  assert.match(api, /async function loadGroup/);
  assert.match(api, /async function loadGroupMembers/);
  assert.match(api, /mw_dm_group_members\?select=role&group_id/);
  assert.match(readFileSync(new URL('../milkyway/app/data/groups.js', import.meta.url), 'utf8'), /return !status \|\| \['active', 'approved'\]\.includes\(status\)/);
  assert.match(reliabilityMigration, /add column if not exists caption text not null default ''/i);
  assert.match(reliabilityMigration, /add column if not exists description text not null default ''/i);
  assert.match(api, /created_by: group\.created_by/);
  assert.match(api, /listCreatedGroups/);
  assert.match(inbox, /isActiveGroupMember\(group\)/);
  assert.match(view, /isActiveGroupMember\(member/);
  assert.match(view, /canDelete = creator \|\| \['admin', 'co_admin', 'owner'\]\.includes\(group\.role\)/);
  assert.match(view, /deleteGroup\(groupId\)/);
  assert.match(inbox, /bindLongPress\(row, \(\) => this\.#openGroupActions\(group\)\)/);
  assert.match(view, /bindLongPress\(bubble, \(\) => this\.#openMessageActions\(row\)\)/);
  assert.match(view, /clearGroupMessages\(groupId\)/);
  assert.match(view, /deleteGroupMessage\(groupId, selected\.id\)/);
  assert.match(api, /'clear-messages': async/);
  assert.match(api, /'delete-message': async/);
  assert.match(api, /Only group admins or the creator can clear messages/);
  assert.match(api, /Only the sender or a group admin can delete this message/);
  assert.match(data, /request\('clear-messages'/);
  assert.match(data, /request\('delete-message'/);
  assert.match(longPress, /pointerdown/);
  assert.match(longPress, /contextmenu/);
  assert.match(moderationMigration, /sender_id = auth\.uid\(\)\s+or public\.mw_dm_is_group_admin/);
  assert.match(moderationMigration, /role in \('admin', 'co_admin', 'owner'\)/);
  assert.match(approvalMigration, /join_status in \('active', 'approved', 'pending', 'invited'\)/);
  assert.match(approvalMigration, /role in \('admin', 'co_admin', 'member', 'owner'\)/);
  assert.match(approvalMigration, /Only group admins or the creator can delete the group/);
  assert.match(repair, /supabase\/migrations\/20261212_milkyway_group_message_moderation\.sql/);
  assert.match(repair, /supabase\/migrations\/20261211_milkyway_group_approved_owner\.sql/);
  assert.match(repair, /Only group admins or the creator can delete the group/);
  assert.match(repair, /supabase\/migrations\/20261219_milkyway_dm_privacy_calls_groups\.sql/);
  assert.match(bootstrap, /supabase\/migrations\/20261219_milkyway_dm_privacy_calls_groups\.sql/);
  assert.match(repair, /supabase\/migrations\/20261220_milkyway_dm_privacy_metadata_fallback\.sql/);
  assert.match(bootstrap, /supabase\/migrations\/20261220_milkyway_dm_privacy_metadata_fallback\.sql/);
  assert.equal(bootstrap, repair);
});

test('DM media notes include private one-view storage and recording controls', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261208_milkyway_dm_media_notes.sql', import.meta.url), 'utf8');
  const composer = readFileSync(new URL('../milkyway/app/ui/chat-composer.js', import.meta.url), 'utf8');
  const media = readFileSync(new URL('../milkyway/app/data/chat-media.js', import.meta.url), 'utf8');
  const direct = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  const group = readFileSync(new URL('../milkyway/app/ui/group-view.js', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/milkyway-message.js', import.meta.url), 'utf8');
  assert.match(migration, /values \(\s*'mw-dm-ephemeral', 'mw-dm-ephemeral', false/i);
  assert.match(migration, /mw_message_consume_once/);
  assert.match(migration, /mw_message_complete_once/);
  assert.match(migration, /mw_dm_ephemeral_media_allowed/);
  assert.match(composer, /MediaRecorder/);
  assert.match(composer, /getUserMedia/);
  assert.match(composer, /dm-waveform/);
  assert.match(composer, /video-note-playback/);
  assert.match(composer, /viewOnce/);
  assert.match(composer, /recordingStarting/);
  assert.match(composer, /cancelRecording\(\)/);
  assert.match(composer, /dm-composer-actions/);
  assert.match(media, /mw-dm-ephemeral/);
  assert.match(media, /consume-once/);
  assert.match(direct, /sendDirectMedia/);
  assert.match(direct, /this\.composer\.cancelRecording\(\)/);
  assert.match(group, /sendGroupMedia/);
  assert.match(group, /this\.composer\.cancelRecording\(\)/);
  assert.match(api, /mw_message_send_once/);
  assert.match(api, /mw_message_complete_once/);
});

test('Walkie-Talkie page keeps push-to-talk, realtime history and replay in one protected view', () => {
  const walkie = readFileSync(new URL('../milkyway/app/ui/walkie-talkie.js', import.meta.url), 'utf8');
  const groups = readFileSync(new URL('../milkyway/app/data/groups.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const shell = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const composer = readFileSync(new URL('../milkyway/app/ui/chat-composer.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const inbox = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  assert.match(walkie, /pointerdown/);
  assert.match(walkie, /pointerup/);
  assert.match(walkie, /sendDirectMedia/);
  assert.match(walkie, /sendGroupWalkie/);
  assert.match(walkie, /loadGroupWalkieHistory/);
  assert.match(walkie, /onMessage/);
  assert.match(walkie, /downloadGroupWalkie/);
  assert.match(walkie, /walkie-feed/);
  assert.match(walkie, /walkie-unlock/);
  assert.match(walkie, /walkieReplay/);
  assert.match(walkie, /autoPlay\.checked/);
  assert.match(groups, /filter: `group_id=eq\.\$\{id\}`/);
  assert.match(groups, /removeChannel\(entry\.channel\)/);
  assert.match(walkie, /cancelRecording\(\)/);
  assert.match(main, /function showWalkie\(person = null\)/);
  assert.match(main, /else if \(nav === 'walkie'\) showWalkie\(\)/);
  assert.match(shell, /id="walkieView"/);
  assert.match(shell, /data-nav="walkie"/);
  assert.match(inbox, /mw:open-walkie/);
  assert.match(composer, /chat-video-note/);
  assert.match(styles, /\.dm-composer-actions \.chat-video-note \{[^}]*#c92f50/);
  assert.match(styles, /\.walkie-view \{/);
  assert.match(styles, /grid-template-columns: repeat\(6, minmax\(0, 1fr\)\)/);
  assert.match(styles, /\.walkie-talk-button/);
});

test('Group Walkie audio is membership-authorized and stored privately', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261210_milkyway_group_walkie.sql', import.meta.url), 'utf8');
  const groups = readFileSync(new URL('../api/milkyway-groups.js', import.meta.url), 'utf8');
  const walkieSchema = readFileSync(new URL('../supabase/migrations/20261224_milkyway_walkie_transmissions.sql', import.meta.url), 'utf8');
  const media = readFileSync(new URL('../milkyway/app/data/chat-media.js', import.meta.url), 'utf8');
  assert.match(migration, /'mw-group-walkie', 'mw-group-walkie', false/);
  assert.match(migration, /mw_dm_is_group_member/);
  assert.match(groups, /requireActiveGroupMember/);
  assert.match(groups, /body\.storagePath !== storagePath/);
  assert.match(groups, /walkie-history/);
  assert.match(groups, /Number\.isInteger\(duration\)/);
  assert.match(groups, /duration,?$/m);
  assert.match(walkieSchema, /add column if not exists duration integer not null default 0/);
  assert.match(walkieSchema, /alter publication supabase_realtime add table public\.mw_messages/);
  assert.match(walkieSchema, /alter publication supabase_realtime add table public\.mw_dm_group_messages/);
  assert.match(media, /from\('mw-group-walkie'\)\.download/);
  assert.match(media, /from\('mw-group-walkie'\)\.upload/);
});

test('Watch Together synchronizes authorized chat playback and cleans up its player', () => {
  const watch = readFileSync(new URL('../milkyway/app/ui/watch-party.js', import.meta.url), 'utf8');
  const direct = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  const group = readFileSync(new URL('../milkyway/app/ui/group-view.js', import.meta.url), 'utf8');
  const messages = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261209_milkyway_watch_party.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.ok(watch.includes("`mw-watch:dm:${[auth.userId, this.roomId].sort().join(':')}`"));
  assert.match(watch, /\.on\('broadcast', \{ event: 'watch-party' \}/);
  assert.match(watch, /'play', 'pause', 'seek', 'sync'/);
  assert.match(watch, /youtube-nocookie\.com\/embed/);
  assert.match(watch, /removeChannel\(channel\)/);
  assert.match(watch, /player\.pause\(\)[\s\S]*player\.removeAttribute\('src'\)/);
  assert.match(watch, /className: 'watch-party-sheet'/);
  assert.match(watch, /this\.#uploadFile\(segments, file, info\.type, token\)/);
  assert.match(watch, /xhr\.upload\.addEventListener\('progress'/);
  assert.match(watch, /parsed\.type === 'external' \|\| parsed\.type === 'link'/);
  assert.match(watch, /title: this\.titleInput\.value/);
  assert.match(direct, /watchParty\.join\('dm'/);
  assert.match(direct, /watchableUrl\(row\.body\)/);
  assert.match(direct, /messageDeleteSheet/);
  assert.match(direct, /deleteForEveryone\(selected\.id\)/);
  assert.doesNotMatch(direct, /confirm\(`\$\{t\('deleteForMe'\)\}\?/);
  assert.match(messages, /export async function deleteForEveryone/);
  assert.match(messages, /method: 'DELETE'/);
  assert.match(group, /watchParty\.join\('group'/);
  assert.match(group, /watchableUrl\(row\.body\)/);
  assert.match(migration, /mw_watch_party_channel_access/);
  assert.match(migration, /realtime\.messages/);
  assert.match(migration, /mw_dm_is_group_member/);
  assert.match(repair, /20261209_milkyway_watch_party\.sql/);
  assert.match(worker, /ui\/watch-party\.js/);
});

test('voice presets process chat recordings and published Live audio with deterministic cleanup', () => {
  const effects = readFileSync(new URL('../milkyway/app/ui/voice-effects.js', import.meta.url), 'utf8');
  const composer = readFileSync(new URL('../milkyway/app/ui/chat-composer.js', import.meta.url), 'utf8');
  const liveSession = readFileSync(new URL('../milkyway/app/ui/live-session.js', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  for (const preset of ['normal', 'child', 'female', 'male', 'robot', 'chipmunk', 'monster', 'radio']) {
    assert.match(effects, new RegExp(`id: '${preset}'`));
  }
  assert.match(effects, /createScriptProcessor/);
  assert.match(effects, /createMediaStreamDestination/);
  assert.match(effects, /close\(\)[\s\S]*context\.close/);
  assert.match(composer, /createVoiceEffects\(stream, this\.voicePreset\)/);
  assert.match(composer, /effects\?\.close\(\)/);
  assert.match(liveSession, /publishTrack\(capture\.track, \{ source: this\.sdk\.Track\.Source\.Microphone \}\)/);
  assert.match(liveSession, /setVoicePreset\(id\)/);
  assert.match(liveSession, /#releaseVoiceCapture/);
  assert.match(liveView, /data-act': 'voice'/);
  assert.match(liveView, /voicePicker\(session\)/);
  assert.match(worker, /ui\/voice-effects\.js/);
});

test('ordinary LiveKit token checks avoid RoomService management requests', async () => {
  const originalFetch = globalThis.fetch;
  const previousEnv = Object.fromEntries(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].map(key => [key, process.env[key]]));
  let requests = 0;
  process.env.LIVEKIT_URL = 'wss://live.example.test';
  process.env.LIVEKIT_API_KEY = 'test-key';
  process.env.LIVEKIT_API_SECRET = 'test-secret';
  globalThis.fetch = async () => { requests++; throw new Error('Unexpected LiveKit management request.'); };
  try {
    assert.equal(await livekitUsable(), true);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('LiveKit reads Cloudflare bindings first and identifies missing credentials by name', () => {
  const bindings = {
    LIVEKIT_URL: 'wss://binding-live.example.test',
    LIVEKIT_API_KEY: 'binding-key',
    LIVEKIT_API_SECRET: 'binding-secret',
  };
  assert.equal(livekitConfigured(bindings), true);
  assert.equal(livekitUrl(bindings), bindings.LIVEKIT_URL);
  assert.equal(livekitConfigurationError({ LIVEKIT_URL: bindings.LIVEKIT_URL, LIVEKIT_API_KEY: '' }),
    'LiveKit is not configured. Missing LIVEKIT_API_KEY, LIVEKIT_API_SECRET. Set LIVEKIT_URL in [vars] and LIVEKIT_API_KEY / LIVEKIT_API_SECRET as Cloudflare secrets.');
  assert.match(livekitConfigurationError({ ...bindings, LIVEKIT_URL: 'not-a-url' }), /LIVEKIT_URL is invalid/);
  const claims = JSON.parse(Buffer.from(accessToken({ identity: A, room: `dm-call-${A}-${B}`, canPublish: true }, bindings).split('.')[1], 'base64url'));
  assert.equal(claims.iss, bindings.LIVEKIT_API_KEY);
  assert.equal(claims.sub, A);
  assert.equal(claims.video.room, `dm-call-${A}-${B}`);
});

test('Hosted API routes dispatch DM video-call tokens to the configured LiveKit signer', async () => {
  assert.equal(SCREEN_SHARE, 3);
  const fetchAdapter = readFileSync(new URL('../api/_lib/fetch-adapter.js', import.meta.url), 'utf8');
  const cloudflareApi = readFileSync(new URL('../functions/api/_middleware.js', import.meta.url), 'utf8');
  const netlifyApi = readFileSync(new URL('../netlify/functions/milkyway-api.mjs', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(fetchAdapter, /'milkyway-call': call/);
  assert.match(cloudflareApi, /runApi\(name, request, env\)/);
  assert.match(netlifyApi, /runApi\(context\.params\.name, request\)/);
  assert.match(netlifyApi, /path: '\/api\/:name'/);
  assert.match(server, /app\.all\('\/api\/:name'/);

  const originalFetch = globalThis.fetch;
  const callId = P(81);
  const call = {
    id: callId, caller_id: A, callee_id: B, status: 'accepted',
    offer: { mode: 'video', callType: 'video', videoEnabled: true }, created_at: new Date().toISOString(),
  };
  globalThis.fetch = async address => {
    const url = String(address);
    if (url.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: A }), { status: 200 });
    if (url.includes('/rest/v1/mw_dm_calls?')) return new Response(JSON.stringify([call]), { status: 200 });
    if (url.includes('/rest/v1/mw_profiles?')) return new Response('[]', { status: 200 });
    throw new Error(`Unexpected DM token request: ${url}`);
  };
  try {
    const response = await runApi('milkyway-call', new Request(`https://www.masiyatunda.com/api/milkyway-call?action=token`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-session', apikey: 'test-public-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: callId, name: 'Caller' }),
    }), {
      LIVEKIT_URL: 'wss://binding-live.example.test',
      LIVEKIT_API_KEY: 'binding-key',
      LIVEKIT_API_SECRET: 'binding-secret',
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.serverUrl, 'wss://binding-live.example.test');
    assert.equal(payload.mode, 'video');
    assert.equal(payload.callType, 'video');
    assert.equal(payload.videoEnabled, true);
    assert.equal(payload.isVideo, true);
    assert.equal(payload.identity, A);
    const [headerPart, claimsPart, signature] = payload.token.split('.');
    const header = JSON.parse(Buffer.from(headerPart, 'base64url'));
    const claims = JSON.parse(Buffer.from(claimsPart, 'base64url'));
    assert.equal(header.alg, 'HS256');
    assert.equal(signature, createHmac('sha256', 'binding-secret').update(`${headerPart}.${claimsPart}`).digest('base64url'));
    assert.equal(claims.iss, 'binding-key');
    assert.equal(claims.sub, A);
    assert.equal(claims.video.room, `dm-call-${A}-${B}`);
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.canPublish, true);
    assert.equal(claims.video.canSubscribe, true);
    assert.equal(claims.video.canPublishData, true);
    assert.deepEqual(claims.video.canPublishSources, ['camera', 'microphone']);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(JSON.parse(claims.metadata), { avatar: '', callType: 'video', mode: 'video', videoEnabled: true, isVideo: true });
    const missingResponse = await runApi('milkyway-call', new Request('https://www.masiyatunda.com/api/milkyway-call?action=start', {
      method: 'POST',
      headers: { authorization: 'Bearer test-session', apikey: 'test-public-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ callee: B, mode: 'audio' }),
    }), { LIVEKIT_URL: 'wss://binding-live.example.test' });
    const missing = await missingResponse.json();
    assert.equal(missingResponse.status, 503);
    assert.match(missing.error, /Missing LIVEKIT_API_KEY, LIVEKIT_API_SECRET/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('creator service cache repair and push delivery cover post and incoming-call notifications', () => {
  const creatorMigration = readFileSync(new URL('../supabase/migrations/20261127_milkyway_creator_services_schema_cache.sql', import.meta.url), 'utf8');
  const pushMigration = readFileSync(new URL('../supabase/migrations/20261127_milkyway_push_delivery.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  const pushClient = readFileSync(new URL('../milkyway/app/core/push.js', import.meta.url), 'utf8');
  const pushApi = readFileSync(new URL('../api/fcm.js', import.meta.url), 'utf8');
  assert.match(creatorMigration, /alter table public\.mw_creator_services[\s\S]*notify pgrst, 'reload schema'/i);
  assert.match(creatorMigration, /grant usage on schema public to anon, authenticated/i);
  assert.match(creatorMigration, /grant select on public\.mw_creator_services to anon, authenticated/i);
  assert.match(pushMigration, /vault\.decrypted_secrets/);
  assert.match(pushMigration, /mw_post_notifications_push/);
  assert.match(pushMigration, /mw_dm_calls_push/);
  assert.match(pushApi, /createCipheriv/);
  assert.match(pushApi, /FCM_WEBHOOK_SECRET/);
  assert.match(pushClient, /applicationServerKey/);
  assert.match(worker, /data\.post/);
  assert.match(worker, /data\.call/);
  assert.match(pushApi, /isVideo: String\(mode === 'video'\)/);
  assert.match(pushApi, /isVideo: mode === 'video'/);
  assert.match(worker, /callType:call\.callType,videoEnabled:call\.videoEnabled,isVideo:call\.isVideo/);
  assert.match(repair, /mw_push_delivery_relay/);
});

function fakeSupabase(routes) {
  const calls = [];
  globalThis.fetch = async url => {
    const address = String(url);
    calls.push(address);
    const match = routes.find(([pattern]) => address.includes(pattern));
    const body = match ? match[1] : [];
    return new Response(JSON.stringify(typeof body === 'function' ? body(address) : body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return calls;
}

async function call(query, headers = {}) {
  let status = 200, payload;
  const res = { headersSent: false, setHeader() { return res; }, status(code) { status = code; return res; }, json(value) { payload = value; res.headersSent = true; return res; } };
  await feed({ method: 'GET', headers, query }, res);
  return { status, payload };
}

test('legacy message privacy settings match the profile or saved Auth preference used by RLS', async () => {
  const originalFetch = globalThis.fetch;
  let user = { id: A, user_metadata: {} };
  let profileRule = 'nobody';
  let profileReads = 0;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) return new Response(JSON.stringify(user), { status: 200 });
    if (url.includes('/rpc/mw_get_preferences')) {
      return new Response(JSON.stringify({ message: 'Could not find the function public.mw_get_preferences' }), {
        status: 404, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/rest/v1/mw_profiles?')) {
      profileReads++;
      return new Response(JSON.stringify([{ allow_messages: profileRule }]), { status: 200 });
    }
    throw new Error(`Unexpected legacy preference request: ${url}`);
  };
  try {
    const request = () => runApi('milkyway-account', new Request('https://www.masiyatunda.com/api/milkyway-account?action=preferences', {
      headers: { authorization: 'Bearer test-token' },
    }));
    let response = await request();
    assert.equal(response.status, 200);
    let result = await response.json();
    assert.equal(result.preferences.allowMessages, 'nobody');
    assert.equal(profileReads, 1);

    user = { id: A, user_metadata: { mw_preferences: { allowMessages: 'everyone' } } };
    response = await request();
    assert.equal(response.status, 200);
    result = await response.json();
    assert.equal(result.preferences.allowMessages, 'everyone');
    assert.equal(profileReads, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('group creation API validates join mode and delegates creation to the secure RPC', async () => {
  const originalFetch = globalThis.fetch;
  const groupId = P(95);
  const calls = fakeSupabase([
    ['/auth/v1/user', { id: A, email: 'member@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' }],
    ['/rpc/mw_group_create_advanced', groupId],
    ['/rest/v1/mw_dm_groups?', [{ id: groupId, name: 'Community', join_mode: 'open', created_by: A }]],
  ]);
  try {
    const response = await runApi('milkyway-groups', new Request('https://www.masiyatunda.com/api/milkyway-groups?action=create', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Community', joinMode: 'open', membersCanInvite: true }),
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.group.id, groupId);
    assert.equal(result.group.join_mode, 'open');
    assert.ok(calls.some(url => url.includes('/rpc/mw_group_create_advanced')));

    const invalid = await runApi('milkyway-groups', new Request('https://www.masiyatunda.com/api/milkyway-groups?action=create', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Community', joinMode: 'automatic' }),
    }));
    assert.equal(invalid.status, 400);
  } finally { globalThis.fetch = originalFetch; }
});

test('group list keeps Walkie-Talkie conversations available when newer group columns are missing', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async input => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/auth/v1/user')) return new Response(JSON.stringify({ id: A }), { status: 200 });
    if (url.includes('/rest/v1/mw_dm_group_members?')) {
      if (url.includes('join_status')) {
        return new Response(JSON.stringify({
          code: '42703',
          message: 'column mw_dm_group_members.join_status does not exist',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('avatar_url')) {
        return new Response(JSON.stringify({
          code: '42703',
          message: 'column mw_dm_groups_1.avatar_url does not exist',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('join_mode')) {
        return new Response(JSON.stringify({
          code: '42703',
          message: 'column mw_dm_groups_1.join_mode does not exist',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('caption')) {
        return new Response(JSON.stringify({
          code: '42703',
          message: 'column mw_dm_groups_1.caption does not exist',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify([{
        role: 'member',
        mw_dm_groups: { id: P(97), name: 'Community', caption: '' },
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/rest/v1/mw_dm_groups?')) {
      if (url.includes('caption')) {
        return new Response(JSON.stringify({
          code: '42703',
          message: 'column mw_dm_groups.caption does not exist',
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  try {
    const response = await runApi('milkyway-groups', new Request('https://www.masiyatunda.com/api/milkyway-groups?action=list', {
      headers: { authorization: 'Bearer test-token' },
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.groups[0].name, 'Community');
    assert.equal(result.groups[0].avatar_url, '');
    assert.equal(result.groups[0].join_mode, 'invite_only');
    assert.equal(result.groups[0].join_status, 'active');
    assert.equal(result.groups[0].is_active, true);
    const groupQueries = urls.filter(url => url.includes('/rest/v1/mw_dm_group_members?'));
    assert.equal(groupQueries.length, 5);
    assert.match(groupQueries[0], /join_status/);
    assert.match(groupQueries[1], /avatar_url/);
    assert.match(groupQueries[2], /join_mode/);
    assert.match(groupQueries[3], /caption/);
    assert.doesNotMatch(groupQueries[4], /join_status|caption|avatar_url|join_mode/);
    const createdGroupQueries = urls.filter(url => url.includes('/rest/v1/mw_dm_groups?'));
    assert.equal(createdGroupQueries.length, 2);
    assert.match(createdGroupQueries[0], /caption/);
    assert.doesNotMatch(createdGroupQueries[1], /caption/);
  } finally { globalThis.fetch = originalFetch; }
});

test('group detail falls back when legacy membership columns are absent', async () => {
  const originalFetch = globalThis.fetch;
  const id = P(98);
  const memberQueries = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes('/auth/v1/user')) return new Response(JSON.stringify({ id: A }), { status: 200 });
    if (url.includes('/rest/v1/mw_dm_groups?')) {
      return new Response(JSON.stringify([{ id, name: 'Legacy', created_by: A, join_mode: 'invite_only' }]), { status: 200 });
    }
    if (url.includes('/rest/v1/mw_dm_group_members?')) {
      memberQueries.push(url);
      if (url.includes('join_status')) {
        return new Response(JSON.stringify({ code: '42703', message: 'column mw_dm_group_members.join_status does not exist' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('invited_by')) {
        return new Response(JSON.stringify({ code: '42703', message: 'column mw_dm_group_members.invited_by does not exist' }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([{ user_id: A, role: 'admin', joined_at: new Date().toISOString() }]), { status: 200 });
    }
    if (url.includes('/rest/v1/mw_dm_group_blocks?')) return new Response('[]', { status: 200 });
    throw new Error(`Unexpected legacy group detail request: ${url}`);
  };
  try {
    const response = await runApi('milkyway-groups', new Request(`https://www.masiyatunda.com/api/milkyway-groups?action=group&id=${id}`, {
      headers: { authorization: 'Bearer test-token' },
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.members[0].join_status, 'active');
    assert.equal(memberQueries.length, 3);
    assert.match(memberQueries[0], /join_status/);
    assert.match(memberQueries[1], /invited_by/);
    assert.doesNotMatch(memberQueries[2], /join_status|invited_by/);
  } finally { globalThis.fetch = originalFetch; }
});

test('one-view DM API requires a private consume RPC and deletes media before returning bytes', async () => {
  const originalFetch = globalThis.fetch;
  const id = P(96);
  const path = `${A}/${id}.webm`;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (url.includes('/auth/v1/user')) return new Response(JSON.stringify({ id: B }), { status: 200 });
    if (url.includes('/rpc/mw_message_consume_once')) {
      return new Response(JSON.stringify({
        message: { id, message_type: 'voice_note' },
        payload: { bucket: 'mw-dm-ephemeral', object_path: path, content_type: 'audio/webm', body: '', metadata: {} },
      }), { status: 200 });
    }
    if (url.includes('/storage/v1/object/mw-dm-ephemeral/') && (init.method || 'GET') === 'GET') {
      return new Response(new Uint8Array([82, 73, 70, 70]), { status: 200, headers: { 'Content-Type': 'audio/webm' } });
    }
    if (url.includes('/storage/v1/object/mw-dm-ephemeral') && init.method === 'DELETE') {
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/rpc/mw_message_complete_once')) return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ message: 'Unexpected request' }), { status: 500 });
  };
  try {
    const response = await runApi('milkyway-message', new Request('https://www.masiyatunda.com/api/milkyway-message?action=consume-once', {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store, private, max-age=0');
    assert.equal(response.headers.get('content-type'), 'audio/webm');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [82, 73, 70, 70]);
    assert.ok(calls.some(call => call.url.includes('/storage/v1/object/mw-dm-ephemeral') && call.method === 'DELETE'));
    assert.ok(calls.some(call => call.url.includes('/rpc/mw_message_complete_once')));
  } finally { globalThis.fetch = originalFetch; }
});

test('direct-message Delete for everyone uses authenticated RPC ownership checks', async () => {
  const originalFetch = globalThis.fetch;
  const id = P(97);
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (url.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: B }), { status: 200 });
    if (url.endsWith('/rpc/mw_message_delete_for_everyone')) {
      return new Response(JSON.stringify(true), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ message: 'Unexpected request' }), { status: 500 });
  };
  try {
    const response = await runApi('milkyway-message', new Request(`https://www.masiyatunda.com/api/milkyway-message?id=${id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer test-token' },
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, deleted: id });
    const deletion = calls.find(call => call.url.endsWith('/rpc/mw_message_delete_for_everyone'));
    assert.equal(deletion.method, 'POST');
    assert.deepEqual(JSON.parse(deletion.body), { p_id: id });
    assert.equal(calls.some(call => call.url.includes('/rest/v1/mw_messages?') && call.method === 'DELETE'), false);
  } finally { globalThis.fetch = originalFetch; }

  const migration = readFileSync(new URL('../supabase/migrations/20261223_milkyway_dm_delete_for_everyone.sql', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/milkyway-message.js', import.meta.url), 'utf8');
  assert.match(api, /rpc\/mw_message_delete_for_everyone/);
  assert.match(migration, /message\.sender_id = me/);
  assert.match(migration, /coalesce\(message\.view_once, false\) = false/);
  assert.match(migration, /View-once messages cannot be deleted for everyone/);
  assert.match(migration, /grant execute on function public\.mw_message_delete_for_everyone\(uuid\) to authenticated/i);
});

test('feed page returns ready-to-render posts with counts and hides private and audience-restricted posts', async () => {
  const rows = [
    { id: P(1), author_id: A, author_name: 'Asha', caption: 'hi', media_url: 'https://x/photo.webp', media_type: 'image', media_items: ['https://x/photo.webp'], media_preview_items: ['https://x/photo-preview.webp'], audio_url: 'https://x/music.mp3', slideshow_style: 'cinema', created_at: '2026-11-14T10:00:00Z' },
    { id: P(2), author_id: B, author_name: 'Bo', caption: 'secret', media_url: null, media_type: null, created_at: '2026-11-14T09:00:00Z' },
    { id: P(3), author_id: A, author_name: 'Asha', caption: 'only me', media_url: null, media_type: null, created_at: '2026-11-14T08:00:00Z' },
  ];
  const calls = fakeSupabase([
    ['/rest/v1/mw_posts?', rows],
    ['/rest/v1/mw_profiles?', [{ id: A, display_name: 'Asha K', username: 'asha', avatar_url: 'https://x/a.jpg' }]],
    ['/rpc/mw_privacy_flags', { [B]: { private: true } }],
    ['/rpc/mw_post_audiences', [{ post_id: P(3), owner_id: A, audience: 'only_me', can_see: false }]],
    ['/rest/v1/mw_signals?', [{ post_id: P(1), user_id: 'x' }, { post_id: P(1), user_id: 'y' }]],
    ['/rest/v1/mw_echoes?', [{ post_id: P(1) }]],
  ]);
  const { status, payload } = await call({ action: 'page', limit: '5' });
  assert.equal(status, 200);
  assert.doesNotMatch(calls.find(url => url.includes('/mw_posts?')), /author_id=/, 'the For You page is global, not limited to the caller');
  assert.deepEqual(payload.posts.map(post => post.id), [P(1)]);
  assert.deepEqual(payload.posts[0], {
    id: P(1), author: { id: A, name: 'Asha K', username: 'asha', avatar: 'https://x/a.jpg' }, caption: 'hi',
    media: { url: 'https://x/photo.webp', type: 'image', items: ['https://x/photo.webp'], previewItems: ['https://x/photo-preview.webp'], audioUrl: 'https://x/music.mp3', style: 'cinema' }, createdAt: '2026-11-14T10:00:00Z', likes: 2, comments: 1, liked: false, saved: false,
  });
  assert.equal(payload.next, null);
  // One posts read, then every lookup in parallel — never per-post requests.
  assert.equal(calls.filter(url => url.includes('/mw_posts?')).length, 1);
});

test('Orbit feed resolves portfolio object paths and expired signed URLs to public media URLs', async () => {
  const storageOrigin = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
    || process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://vdyjrnkhdegvcgjzvvdk.supabase.co').replace(/\/+$/, '');
  const rows = [
    { id: P(10), author_id: A, caption: 'image', media_url: 'milkyway/image one.jpg', media_type: 'image', created_at: '2026-11-14T10:00:00Z' },
    { id: P(11), author_id: A, caption: 'video', media_url: `${storageOrigin}/storage/v1/object/sign/portfolio/milkyway/clip.mp4?token=expired`, media_type: 'video', created_at: '2026-11-14T09:00:00Z' },
  ];
  fakeSupabase([
    ['/rest/v1/mw_posts?', rows],
    ['/rest/v1/mw_profiles?', [{ id: A, display_name: 'Asha', username: 'asha', avatar_url: '' }]],
  ]);
  const { status, payload } = await call({ action: 'page', limit: '5' });
  assert.equal(status, 200);
  assert.deepEqual(payload.posts.map(post => post.media.url), [
    `${storageOrigin}/storage/v1/object/public/portfolio/milkyway/image%20one.jpg`,
    `${storageOrigin}/storage/v1/object/public/portfolio/milkyway/clip.mp4`,
  ]);
  assert.deepEqual(payload.posts.map(post => post.media.type), ['image', 'video']);
});

test('shared-post metadata returns public content and excludes private or audience-restricted posts', async () => {
  const row = {
    id: P(9), author_id: A, author_name: 'Asha', title: 'Post title', caption: 'A lovely <post>',
    media_url: 'https://x/photo.webp', media_type: 'image', media_items: [], media_preview_items: ['https://x/preview.webp'],
    created_at: '2026-11-14T10:00:00Z',
  };
  fakeSupabase([
    ['/rest/v1/mw_posts?', [row]],
    ['/rest/v1/mw_profiles?', [{ id: A, display_name: 'Asha K', username: 'asha', avatar_url: '' }]],
    ['/rpc/mw_privacy_flags', {}],
    ['/rpc/mw_post_audiences', []],
  ]);
  const { status, payload } = await call({ action: 'share', id: P(9) });
  assert.equal(status, 200);
  assert.equal(payload.post.title, 'Post title');
  assert.equal(payload.post.author.name, 'Asha K');
  assert.equal(payload.post.caption, 'A lovely <post>');
  assert.equal(payload.post.media.previewItems[0], 'https://x/preview.webp');

  fakeSupabase([
    ['/rest/v1/mw_posts?', [{ ...row, author_id: B }]],
    ['/rest/v1/mw_profiles?', []],
    ['/rpc/mw_privacy_flags', { [B]: { private: true } }],
    ['/rpc/mw_post_audiences', []],
  ]);
  const hidden = await call({ action: 'share', id: P(9) });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.payload.post, null);

  fakeSupabase([
    ['/rest/v1/mw_posts?', [row]],
    ['/rest/v1/mw_profiles?', [{ id: A, display_name: 'Asha K', username: 'asha', avatar_url: '' }]],
    ['/rpc/mw_privacy_flags', {}],
    ['/rpc/mw_post_audiences', [{ post_id: P(9), can_see: false }]],
  ]);
  const audienceHidden = await call({ action: 'share', id: P(9) });
  assert.equal(audienceHidden.payload.post, null);
});

test('shared-post metadata falls back when older schemas lack title and slideshow columns', async () => {
  const calls = [];
  globalThis.fetch = async url => {
    const address = String(url);
    calls.push(address);
    if (address.includes('/rest/v1/mw_posts?') && address.includes('select=title,')) {
      return new Response(JSON.stringify({ message: "Could not find the 'title' column of 'mw_posts' in the schema cache" }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (address.includes('/rest/v1/mw_posts?') && !address.includes('media_preview_items')) {
      return new Response(JSON.stringify([{
        id: P(11), author_id: A, caption: 'Legacy caption', media_url: null, media_type: null,
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (address.includes('/rest/v1/mw_posts?')) {
      return new Response(JSON.stringify({ message: "Could not find the 'media_preview_items' column of 'mw_posts' in the schema cache" }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { status, payload } = await call({ action: 'share', id: P(11) });
  assert.equal(status, 200);
  assert.equal(payload.post.title, '');
  assert.equal(payload.post.caption, 'Legacy caption');
  assert.equal(calls.filter(url => url.includes('/rest/v1/mw_posts?')).length, 3);
});

test('post share page emits escaped post-specific Open Graph metadata and a useful app fallback', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    post: {
      id: P(10), title: 'A post title', author: { name: 'Asha & Co' }, caption: 'A <great> view',
      media: { type: 'image', url: 'https://x/post.webp', previewItems: [] },
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const response = await postShareResponse(`https://milkyway.test/share/${P(10)}`, P(10));
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /property="og:image" content="https:\/\/x\/post\.webp"/);
  assert.match(body, /property="og:title" content="A post title"/);
  assert.match(body, /property="og:description" content="A &lt;great&gt; view"/);
  assert.match(body, /http-equiv="refresh" content="0;url=https:\/\/milkyway\.test\/milkyway\/\?post=/);
  assert.match(body, /<img src="https:\/\/x\/post\.webp"/);
  assert.match(body, /Open this post in MilkyWay/);
  assert.match(body, /property="og:url" content="https:\/\/milkyway\.test\/share\//);

  const crawler = await postShareResponse(`https://milkyway.test/share/${P(10)}`, P(10), 'WhatsApp');
  const crawlerBody = await crawler.text();
  assert.doesNotMatch(crawlerBody, /http-equiv="refresh"/);
  assert.match(crawlerBody, /property="og:image" content="https:\/\/x\/post\.webp"/);
});

test('feed cursor resumes right after the last returned post', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: P(i + 1), author_id: A, caption: '', media_url: null, media_type: null, created_at: `2026-11-14T0${9 - i}:00:00Z` }));
  fakeSupabase([['/rest/v1/mw_posts?', rows], ['/rpc/mw_privacy_flags', {}]]);
  const { payload } = await call({ action: 'page', limit: '4', before: '2026-11-15T00:00:00Z' });
  assert.equal(payload.posts.length, 4);
  assert.equal(payload.next, payload.posts[3].createdAt);
});

test('Orbit Following returns an empty page without an account or followed creators', async () => {
  let calls = fakeSupabase([]);
  let result = await call({ action: 'page', scope: 'following', limit: '5' });
  assert.deepEqual(result.payload, { posts: [], next: null });
  assert.equal(calls.some(url => url.includes('/rest/v1/mw_posts?')), false);

  calls = fakeSupabase([
    ['/auth/v1/user', { id: A }],
    ['/rest/v1/mw_follows?', []],
  ]);
  result = await call({ action: 'page', scope: 'following', limit: '5' }, { authorization: 'Bearer test-token' });
  assert.deepEqual(result.payload, { posts: [], next: null });
  assert.equal(calls.some(url => url.includes('/rest/v1/mw_posts?')), false);
});

test('Orbit Friends returns only posts from mutual follows and handles guests as an empty feed', async () => {
  const mutual = P(30);
  const followingOnly = P(31);
  const followerOnly = P(32);
  const calls = fakeSupabase([
    ['/auth/v1/user', { id: A }],
    ['/rest/v1/mw_follows?', address => address.includes(`follower_id=eq.${A}`)
      ? [{ following_id: mutual }, { following_id: followingOnly }]
      : [{ follower_id: mutual }, { follower_id: followerOnly }]],
    ['/rest/v1/mw_posts?', [{
      id: P(1), author_id: mutual, caption: 'Friends post', created_at: '2026-11-14T10:00:00Z',
    }]],
    ['/rpc/mw_privacy_flags', {}],
  ]);
  const guest = await call({ action: 'page', scope: 'friends', limit: '5' });
  assert.deepEqual(guest.payload, { posts: [], next: null });
  assert.equal(calls.some(url => url.includes('/rest/v1/mw_posts?')), false);

  const result = await call({ action: 'page', scope: 'friends', limit: '5' }, { authorization: 'Bearer test-token' });
  const postsQuery = calls.find(url => url.includes('/rest/v1/mw_posts?'));
  assert.equal(result.status, 200);
  assert.match(postsQuery, new RegExp(`author_id=in\\.\\(${mutual}\\)`));
  assert.doesNotMatch(postsQuery, new RegExp(`${followingOnly}|${followerOnly}`));
  assert.deepEqual(result.payload.posts.map(post => post.author.id), [mutual]);
});

test('Orbit Community loads posts from followers and followed creators, not the global feed', async () => {
  const follower = P(20);
  const followed = P(21);
  const calls = fakeSupabase([
    ['/auth/v1/user', { id: A }],
    ['/rest/v1/mw_follows?', address => address.includes(`follower_id=eq.${A}`)
      ? [{ following_id: followed }] : [{ follower_id: follower }]],
    ['/rest/v1/mw_posts?', [
      { id: P(1), author_id: follower, caption: 'Follower post', created_at: '2026-11-14T10:00:00Z' },
      { id: P(2), author_id: followed, caption: 'Followed post', created_at: '2026-11-14T09:00:00Z' },
    ]],
    ['/rpc/mw_privacy_flags', {}],
  ]);
  const result = await call({ action: 'page', scope: 'community', limit: '5' }, { authorization: 'Bearer test-token' });
  const postsQuery = calls.find(url => url.includes('/rest/v1/mw_posts?'));
  assert.equal(result.status, 200);
  assert.match(postsQuery, new RegExp(`author_id=in\\.\\(${followed},${follower}\\)`));
  assert.deepEqual(result.payload.posts.map(post => post.author.id), [follower, followed]);
});

test('Orbit feed falls back to core post columns when slideshow columns are absent', async () => {
  const calls = [];
  globalThis.fetch = async url => {
    const address = String(url);
    calls.push(address);
    if (address.includes('/auth/v1/user')) return new Response('{}', { status: 401 });
    if (address.includes('/rest/v1/mw_posts?')) {
      if (address.includes('media_items')) {
        return new Response(JSON.stringify({ message: "Could not find the 'media_items' column of 'mw_posts' in the schema cache" }), {
          status: 400, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([{
        id: P(4), author_id: A, author_name: 'Asha', caption: 'Existing post',
        media_url: null, media_type: null, created_at: '2026-11-14T10:00:00Z',
      }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { status, payload } = await call({ action: 'page', scope: 'foryou', limit: '5' });
  assert.equal(status, 200);
  assert.deepEqual(payload.posts.map(post => post.id), [P(4)]);
  assert.equal(calls.filter(url => url.includes('/rest/v1/mw_posts?')).length, 2);
  assert.match(calls[0], /media_items/);
  assert.doesNotMatch(calls[1], /media_items|audio_url|slideshow_style/);
  assert.doesNotMatch(calls[1], /author_id=/, 'the For You query remains global');
});

test('Orbit feed falls back when scheduled_at is absent from an older posts schema', async () => {
  const calls = [];
  globalThis.fetch = async url => {
    const address = String(url);
    calls.push(address);
    if (address.includes('/auth/v1/user')) return new Response('{}', { status: 401 });
    if (address.includes('/rest/v1/mw_posts?') && address.includes('scheduled_at')) {
      return new Response(JSON.stringify({ message: "Could not find the 'scheduled_at' column of 'mw_posts' in the schema cache" }), {
        status: 400, headers: { 'Content-Type': 'application/json' },
      });
    }
    if (address.includes('/rest/v1/mw_posts?')) return new Response('[]', { status: 200 });
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const { status, payload } = await call({ action: 'page', scope: 'foryou', limit: '5' });
  assert.equal(status, 200);
  assert.deepEqual(payload, { posts: [], next: null });
  assert.equal(calls.filter(url => url.includes('/rest/v1/mw_posts?')).length, 2);
  assert.match(calls[0], /scheduled_at/);
  assert.doesNotMatch(calls[1], /scheduled_at/);
  assert.doesNotMatch(calls[1], /author_id=/, 'the For You query remains global');
});

test('Orbit feed treats an empty posts table as a successful empty page', async () => {
  fakeSupabase([['/rest/v1/mw_posts?', []]]);
  const { status, payload } = await call({ action: 'page', scope: 'foryou', limit: '5' });
  assert.equal(status, 200);
  assert.deepEqual(payload, { posts: [], next: null });

  const strings = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(strings, /empty:\s*'No posts yet\. Be the first to post!'/);
});

test('Orbit feed subscribes to global post changes and Supabase publishes mw_posts', () => {
  const feed = readFileSync(new URL('../milkyway/app/data/feed.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261116_milkyway_orbit_feed_realtime.sql', import.meta.url), 'utf8');
  const repository = readFileSync(new URL('../api/milkyway-feed.js', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const sync = readFileSync(new URL('../milkyway/app/core/sync.js', import.meta.url), 'utf8');
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const cache = readFileSync(new URL('../sw-cache.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(feed, /table:\s*'mw_posts'/);
  assert.match(feed, /active\?\.refresh\(\)/);
  assert.match(repository, /scope === 'following' \|\| scope === 'friends' \|\| scope === 'community'[\s\S]*author_id=\$\{inList\(uniqueAuthors\)\}/);
  assert.match(repository, /scope === 'community'[\s\S]*follower_id/);
  assert.match(repository, /scope === 'friends'[\s\S]*authors = authors\.filter\(author => followers\.has\(author\)\)/);
  assert.match(repository, /public feed includes every author|POST_FIELDS/);
  assert.match(migration, /using \(public\.mw_profile_posts_visible\(author_id::text\)\)/);
  assert.doesNotMatch(migration, /using\s*\(true\)/i, 'public posts must continue to respect account privacy');
  assert.match(migration, /alter table public\.mw_posts enable row level security/i);
  assert.match(migration, /grant select on public\.mw_posts to anon, authenticated/i);
  assert.match(migration, /mw_posts_orbit_read/);
  assert.match(migration, /alter publication supabase_realtime add table public\.mw_posts/i);
  assert.match(view, /source\.load\(\)\.then\(\(\) => source\.refresh\(\)\)/);
  assert.match(view, /source\?\.source\.error[\s\S]*feedLoadFailed/);
  assert.match(view, /if \(this\.pager\.items\.length \|\| hasFeedPosts\(source\?\.source\?\.value\)\)\s*\{\s*this\.#setStatus\(null\)/);
  assert.match(view, /this\.#setStatus\(this\.pager\.items\.length \|\| hasFeedPosts\(source\.source\.value\) \? null : 'loading'\)/);
  assert.match(view, /if \(this\.scope === 'foryou'\) items = weave\(items, this\.promo\)/);
  assert.match(feed, /loadPublicPosts\(sb, \{ publishedOnly: true \}\)/);
  assert.match(main, /setScope\('community'\)/);
  assert.match(main, /'following', 'friends', 'community'/);
  assert.match(view, /this\.scope === 'friends' \? 'emptyFriends'/);
  assert.match(main, /button\.dataset\.scope === next[\s\S]*button\.hasAttribute\('data-community'\)/);
  assert.match(main, /value = Promise\.resolve\(\)\.then\(loader\)\.catch\(error => \{\s*value = null;\s*throw error;/);
  assert.match(sync, /get error\(\) \{ return error; \}/);
  assert.match(net, /let online = navigator\.onLine !== false/);
  assert.match(net, /export const isOnline = \(\) => navigator\.onLine !== false/);
  assert.doesNotMatch(sync, /if \(flushing \|\| !isOnline\(\)\) return/);
  assert.match(sync, /if \(send\) \{\s*try \{ await send\(op\)/);
  assert.match(view, /if \(source\?\.source\.error\) return this\.\S+\('feedLoadFailed', source\.source\.error\)/);
  assert.match(view, /if \(!isOnline\(\)\) return this\.\S+\('offline'\)/);
  assert.match(main, /import \{ auth, isOnline \}/);
  assert.doesNotMatch(main, /navigator\.onLine/);
  assert.match(main, /bus\.on\('offline',[\s\S]*scheduleConnectivityRefresh\(\)/);
  assert.match(feed, /const publicPosts = await loadPublicPosts\(sb, \{ publishedOnly: true \}\)/);
  assert.doesNotMatch(feed, /postsPoll|using refresh fallback|catch\(\(\) => false\)/);
  assert.match(cache, /fetch\(request, \{ cache: 'no-cache' \}\)[\s\S]*try \{\s*return await refresh\(\);\s*\} catch \{\s*return saved \|\|/);
  assert.doesNotMatch(worker, /savedVideo|VIDEO_CACHES|mw-reconnect|caches\.open\('mw-media-v1'\)/);
  assert.match(worker, /directMedia:\s*true/);
  assert.match(worker, /milkyway-v260-live-settings-video-publish/);
});

test('DM call schema migration repairs call columns and reloads PostgREST schema', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261123_milkyway_dm_calls_schema.sql', import.meta.url), 'utf8');
  for (const column of ['caller_id', 'callee_id', 'created_at', 'status']) {
    assert.match(migration, new RegExp(`add column if not exists ${column}\\b`, 'i'));
  }
  assert.match(migration, /created_at set not null/i);
  assert.match(migration, /status set not null/i);
  assert.match(migration, /mw_dm_calls_incoming_idx/);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
});

test('DM privacy defaults missing profiles safely and call RLS is participant-scoped', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261219_milkyway_dm_privacy_calls_groups.sql', import.meta.url), 'utf8');
  const metadataMigration = readFileSync(new URL('../supabase/migrations/20261220_milkyway_dm_privacy_metadata_fallback.sql', import.meta.url), 'utf8');
  assert.match(migration, /coalesce\(\(\s*select to_jsonb\(profile\)->>'allow_messages'[\s\S]*?\), 'everyone'\)/);
  assert.match(migration, /profile\.id = sender[\s\S]*?is_banned/);
  assert.match(migration, /block\.blocker_id = sender[\s\S]*?block\.blocked_id = receiver/);
  assert.match(migration, /alter table public\.mw_dm_calls enable row level security/i);
  assert.match(migration, /for insert to authenticated\s+with check \(caller_id = auth\.uid\(\) and callee_id <> auth\.uid\(\)\)/i);
  assert.match(migration, /for select to authenticated\s+using \(caller_id = auth\.uid\(\) or callee_id = auth\.uid\(\)\)/i);
  assert.match(migration, /for update to authenticated\s+using \(caller_id = auth\.uid\(\) or callee_id = auth\.uid\(\)\)/i);
  assert.match(migration, /grant update \(status, answer, ended_at\) on public\.mw_dm_calls to authenticated/i);
  assert.match(metadataMigration, /raw_user_meta_data #>> '\{mw_preferences,allowMessages\}'/);
  assert.match(metadataMigration, /to_regprocedure\('public\.mw_get_preferences\(\)'\) is null/);
  assert.match(metadataMigration, /receiver_rule\.allow_messages = 'everyone'/);
});

test('message-send authorization errors retain SQLSTATE and verify the current permission before blaming privacy', () => {
  const network = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const messages = readFileSync(new URL('../milkyway/app/data/messages.js', import.meta.url), 'utf8');
  const inbox = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');
  const translations = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(network, /this\.code = metadata\.code/);
  assert.match(messages, /client\.auth\.getUser\(\)/);
  assert.match(messages, /client\.rpc\('mw_dm_contact_allowed'/);
  assert.match(inbox, /diagnosis === 'privacy' \? t\('cantMessage'\)/);
  assert.match(translations, /messageSessionChanged:/);
  assert.match(translations, /messagePermissionIssue:/);
});

test('DM call start writes the verified session user as caller', async () => {
  const originalFetch = globalThis.fetch;
  const callId = P(123);
  let inserted;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: A }), { status: 200 });
    if (url.includes('/rest/v1/mw_dm_calls')) {
      if (init.method === 'POST') {
        inserted = {
          body: JSON.parse(init.body),
          authorization: new Headers(init.headers).get('Authorization'),
        };
        return new Response(JSON.stringify([{
          id: callId, caller_id: A, callee_id: B, status: 'ringing',
          offer: { mode: 'audio' }, created_at: new Date().toISOString(),
        }]), { status: 201 });
      }
      return new Response('[]', { status: 200 });
    }
    if (url.includes('/realtime/v1/api/broadcast')) return new Response('{}', { status: 200 });
    throw new Error(`Unexpected DM call start request: ${url}`);
  };
  try {
    const response = await runApi('milkyway-call', new Request('https://www.masiyatunda.com/api/milkyway-call?action=start', {
      method: 'POST',
      headers: { authorization: 'Bearer verified-session', apikey: 'test-public-key', 'content-type': 'application/json' },
      body: JSON.stringify({ callee: B, callType: 'audio' }),
    }), {
      LIVEKIT_URL: 'wss://binding-live.example.test',
      LIVEKIT_API_KEY: 'binding-key',
      LIVEKIT_API_SECRET: 'binding-secret',
    });
    assert.equal(response.status, 200);
    assert.equal(inserted.body.caller_id, A);
    assert.equal(inserted.body.callee_id, B);
    assert.equal(inserted.authorization, 'Bearer verified-session');
  } finally { globalThis.fetch = originalFetch; }
});

test('LIVE room member updated_at is selected, repaired, and reloaded into PostgREST cache', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261124_milkyway_live_member_updated_at.sql', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/milkyway-live-room.js', import.meta.url), 'utf8');
  assert.match(migration, /add column if not exists updated_at timestamptz/i);
  assert.match(migration, /set updated_at = now\(\)\s+where updated_at is null/i);
  assert.match(migration, /alter column updated_at set default now\(\)/i);
  assert.match(migration, /alter column updated_at set not null/i);
  assert.match(migration, /mw_live_room_members_updated_idx/);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
  assert.match(api, /mw_live_room_members\?[^`]*select=room_name,user_id,name,avatar,state,host_muted,updated_at&order=updated_at\.desc/);
});

test('LIVE member repair creates the current table, indexes, policies and Realtime publication', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261221_milkyway_live_members_table_repair.sql', import.meta.url), 'utf8');
  assert.match(migration, /create table if not exists public\.mw_live_room_members/i);
  assert.match(migration, /room_id uuid/);
  assert.match(migration, /add column if not exists room_name text/i);
  assert.match(migration, /set room_name = session\.room_name[\s\S]*member\.room_id = session\.id/i);
  assert.match(migration, /information_schema\.columns[\s\S]*column_name = 'role'[\s\S]*column_name = 'status'/i);
  assert.match(migration, /add column if not exists updated_at timestamptz/i);
  assert.match(migration, /information_schema\.columns[\s\S]*created_at[\s\S]*created_at::timestamptz/i);
  assert.match(migration, /alter column updated_at set not null/i);
  assert.match(migration, /primary key \(room_name, user_id\)/i);
  assert.match(migration, /mw_live_room_members_room_user_uidx[\s\S]*on public\.mw_live_room_members \(room_name, user_id\)/i);
  assert.match(migration, /mw_live_room_members_updated_idx[\s\S]*on public\.mw_live_room_members \(room_name, updated_at desc\)/i);
  assert.match(migration, /create policy mw_live_members_self_insert[\s\S]*for insert to authenticated/i);
  assert.match(migration, /create policy mw_live_members_self_update[\s\S]*for update to authenticated/i);
  assert.match(migration, /create policy mw_live_members_host_update[\s\S]*for update to authenticated/i);
  assert.match(migration, /alter publication supabase_realtime add table public\.mw_live_room_members/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
});

test('LIVE room UPSERT targets have unique indexes after duplicate rows are reconciled', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261117_milkyway_live_upsert_keys.sql', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/milkyway-live-room.js', import.meta.url), 'utf8');
  assert.match(api, /mw_live_room_members\?on_conflict=room_name,user_id/);
  assert.match(api, /mw_live_room_settings\?on_conflict=room_name/);
  assert.match(migration, /partition by room_name, user_id[\s\S]*row_number > 1/);
  assert.match(migration, /create unique index if not exists mw_live_room_members_room_user_uidx[\s\S]*on public\.mw_live_room_members \(room_name, user_id\)/i);
  assert.match(migration, /partition by room_name[\s\S]*row_number > 1/);
  assert.match(migration, /create unique index if not exists mw_live_room_settings_room_name_uidx[\s\S]*on public\.mw_live_room_settings \(room_name\)/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
});

test('DM call connection uses authenticated LiveKit tokens and reports server configuration failures', () => {
  const callView = readFileSync(new URL('../milkyway/app/ui/call-view.js', import.meta.url), 'utf8');
  const callCss = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const liveKit = readFileSync(new URL('../api/_lib/livekit.js', import.meta.url), 'utf8');
  const callApi = readFileSync(new URL('../api/milkyway-call.js', import.meta.url), 'utf8');
  const translations = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(callApi, /livekitConfigurationError\(ctx\.env\)/);
  assert.doesNotMatch(callApi, /functions\/v1\/livekit-token/);
  assert.match(callApi, /serverUrl:\s*livekitUrl\(ctx\.env\)/);
  assert.match(callApi, /const dmRoomName = call => `dm-call-/);
  assert.match(callApi, /const roomName = dmRoomName\(call\)/);
  assert.match(liveKit, /LIVEKIT_URL.*LIVEKIT_API_KEY.*LIVEKIT_API_SECRET/);
  assert.match(liveKit, /const validLivekitUrl = environment =>/);
  assert.match(liveKit, /environment \? environment\[name\] \?\? '' : process\.env\[name\]/);
  assert.match(liveKit, /ctx\.env/);
  assert.match(liveKit, /url\.pathname === '\/'.*!url\.username/);
  assert.match(callView, /callAccessToken\(roomName, this\.call\.id, auth\.name\)/);
  assert.match(callApi, /offer: \{ transport: 'livekit', mode: callType, callType, videoEnabled, isVideo: videoEnabled, name \}/);
  assert.match(callApi, /payload: \{ id, kind, mode: callType, callType, videoEnabled: callType === 'video', isVideo: callType === 'video' \}/);
  assert.match(callApi, /roomJoin: true, canSubscribe: true, canPublishData: true, canPublish/);
  assert.match(callView, /callTypeOf = call => .*videoEnabled/);
  assert.match(callView, /callTypeOf = call => .*offer\?\.isVideo/);
  assert.match(callView, /videoHint = hint => .*hint\?\.isVideo/);
  assert.match(callView, /this\.camOn = this\.callType === 'video'/);
  assert.match(callView, /callType, videoEnabled, isVideo: videoEnabled, name: auth\.name/);
  assert.match(callView, /navigator\.permissions\.query\(\{ name: 'camera' \}\)/);
  assert.match(callView, /access\.identity !== auth\.userId/);
  assert.match(callView, /#startRingtone/);
  assert.match(callView, /#stopRingtone/);
  assert.match(callView, /track\.attach\(element\)/);
  assert.match(callView, /element\.autoplay = true/);
  assert.match(callView, /element\.playsInline = true/);
  assert.match(callView, /#showMediaError\(error, 'camera publishing'\)/);
  assert.match(callView, /#showMediaError\(error, 'camera toggle'\)/);
  assert.match(callView, /CALL_TOKEN_ENDPOINT = `\$\{config\.api\.base\}\/milkyway-call\?action=token`/);
  assert.match(callView, /action === 'token' \? CALL_TOKEN_ENDPOINT/);
  assert.match(callView, /\.\.\.\(action === 'token' \? \{ cache: 'no-store' \} : \{\}\)/);
  assert.match(callView, /participantIdentity: auth\.userId/);
  assert.match(callView, /roomName: this\.roomName/);
  assert.match(callView, /errorCode: callErrorCode\(error\)/);
  assert.match(callView, /console\.error\(`\[call\] \$\{operation\} failed`, diagnostics, error\)/);
  assert.match(callView, /this\.errorMessage\.textContent = message/);
  assert.match(callView, /callCameraPermissionDenied/);
  assert.match(callView, /class: 'active-session-bar call-return-bar'/);
  assert.match(callView, /window\.addEventListener\('pageshow', resume\)/);
  assert.match(callCss, /\.active-session-bar \{/);
  assert.match(callView, /insufficient permissions\\D\*\(\\d\+\)/);
  assert.doesNotMatch(callCss, /\.call-layer\[data-mode="audio"\] \.call-local/);
  assert.doesNotMatch(callView, /await directCallToken/);
  assert.doesNotMatch(callView, /directTokenEndpoint|directCallToken/);
  assert.match(callView, /await room\.connect\(access\.serverUrl, access\.token/);
  assert.match(callView, /setMicrophoneEnabled\(this\.micOn\)/);
  assert.match(callView, /setCameraEnabled\(this\.camOn/);
  assert.match(callView, /await room\.localParticipant\.setCameraEnabled\(true,[\s\S]*?#showMediaError\(error, 'camera publishing'\)/);
  assert.match(callView, /publication\.track\?\.detach\(\)/);
  assert.match(callView, /room\.disconnect\(\)/);
  assert.match(callView, /playAudioBtn/);
  assert.match(callView, /#enableRemoteAudio/);
  assert.match(callView, /assertRoomAccess/);
  assert.match(callView, /isUsageLimitError/);
  assert.match(callView, /LiveKit usage limit reached/);
  assert.doesNotMatch(callView, /if \(isUsageLimitError\(error\)\) throw error/);
  assert.match(callView, /const access = await callApi\('token', \{ id: callId, name \}\)/);
  assert.match(callView, /this\.retryBtn\.hidden = false/);
  assert.doesNotMatch(callView, /this\.hangUp\('disconnected'\)/);
  assert.match(callView, /callServiceLimited/);
  assert.match(liveKit, /management API usage limit reached/);
  assert.match(translations, /callServiceLimited:/);
});

test('profile post queries reconcile owner columns and cached posts while normalizing media shapes', () => {
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  assert.match(profile, /PROFILE_POST_REQUIRED = \['id', 'caption', 'media_url', 'media_type', 'created_at'\]/);
  assert.match(profile, /PROFILE_POST_OPTIONAL = \['author_id', 'user_id', 'username', 'author_username'/);
  assert.match(profile, /\['author_id', id\],\s*\['user_id', id\]/);
  assert.match(profile, /\.eq\(column, value\)/);
  assert.match(profile, /cachedProfilePosts\(id, username\)/);
  assert.match(profile, /postOwnerId\(post\) === String\(id\)/);
  assert.match(profile, /media\.previewItems/);
  assert.match(profile, /Array\.isArray\(result\.data\) \? result\.data : \[\]/);
  assert.match(profile, /media_url: mediaUrl,[\s\S]*media_type: mediaType,[\s\S]*media_items: mediaItems/);
  assert.match(profile, /Array\.isArray\(post\.media_preview_items\)/);
  assert.match(profile, /\[\.\.\.PROFILE_POST_REQUIRED, 'author_id'\]\.join\(','\)/);
  assert.match(profile, /postsError \|\| t\('retry'\)/);
  assert.match(profile, /profileText\(row\.role \|\| row\.status\)/);
  assert.match(profile, /tab === 'private' && this\.audienceLoadError/);
  assert.match(profile, /from\('mw_post_audience'\)\.select\('post_id,audience'\)/);
  assert.match(profile, /post audiences could not be loaded through the API or direct query/);
});

test('Nova profile toolbar opens Suggested Friends and Notifications with profile-specific sharing', () => {
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  assert.match(profile, /openFollowers\?\.\(profile, \{ tab: 'suggested' \}\)/);
  assert.match(profile, /openNotifications\?\.\(profile\)/);
  assert.match(profile, /url\.searchParams\.set\('profile', profile\.id\)/);
  assert.match(main, /new m\.NotificationsView/);
  assert.match(main, /openNotifications: \(\) => notificationsView\(\)\.then\(view => view\.open\(\)\)/);
  assert.match(main, /params\.get\('profile'\)/);
  assert.match(main, /openProfile\(\{ id: sharedProfileId \}\)/);
});

test('profile crop maps the selected frame into valid source pixels', () => {
  const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8);
  const avatar = calculateCropSourceRect({
    naturalWidth: 1000, naturalHeight: 1000, frameWidth: 400, frameHeight: 400, scale: 0.4,
  });
  assert.ok(avatar);
  closeTo(avatar.x, 0);
  closeTo(avatar.y, 0);
  closeTo(avatar.width, 1000);
  closeTo(avatar.height, 1000);

  const zoomed = calculateCropSourceRect({
    naturalWidth: 1000, naturalHeight: 1000, frameWidth: 400, frameHeight: 400,
    scale: 0.8, panX: 100, panY: -80,
  });
  assert.ok(zoomed);
  closeTo(zoomed.x, 125);
  closeTo(zoomed.y, 350);
  closeTo(zoomed.width, 500);
  closeTo(zoomed.height, 500);

  const cover = calculateCropSourceRect({
    naturalWidth: 1600, naturalHeight: 1200, frameWidth: 520, frameHeight: 236, scale: 0.325,
  });
  assert.ok(cover);
  closeTo(cover.x, 0);
  closeTo(cover.y, (1200 - cover.height) / 2);
  closeTo(cover.width / cover.height, 520 / 236);

  const edge = calculateCropSourceRect({
    naturalWidth: 1000, naturalHeight: 1000, frameWidth: 400, frameHeight: 400,
    scale: 0.8, panX: 10000,
  });
  assert.equal(edge?.x, 0);
});

test('profile crop math is precached for offline profile editing', () => {
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(worker, /app\/ui\/profile-crop-math\.js/);
});

test('profile crop files are uploaded, saved with cache busting, and reflected in profile state', () => {
  const profileView = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const profileData = readFileSync(new URL('../milkyway/app/data/profiles.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../milkyway/app/ui/settings-view.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261206_milkyway_profile_avatar_storage.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  assert.match(profileView, /const file = input\.files\?\.\[0\] \|\| null/);
  assert.match(profileView, /PROFILE_PHOTO_TYPES = new Set\(\['image\/jpeg', 'image\/png', 'image\/webp', 'image\/heic'/);
  assert.match(profileView, /storage\.from\('portfolio'\)\.upload\(uploadedPath, selectedPhoto/);
  assert.match(profileView, /this\.cropper\.open\(optimized\.full, 'avatar'\)/);
  assert.match(profileView, /this\.cropper\.open\(optimized\.full, 'cover'\)/);
  assert.match(profileView, /calculateCropSourceRect\(\{/);
  assert.match(profileView, /context\.drawImage\(this\.image, source\.x, source\.y, source\.width, source\.height/);
  assert.match(profileView, /const file = new File\(\[blob\], `\$\{this\.mode\}-photo\.jpg`/);
  assert.match(profileView, /#saveQuickImage\(framed, mode\)/);
  assert.match(profileView, /upload\(uploadedPath, croppedFile/);
  assert.match(profileView, /cacheBustedProfileImage\(publicUrl\)/);
  assert.match(profileView, /searchParams\.set\('t', String\(Date\.now\(\)\)\)/);
  assert.match(profileView, /#applyProfileImages\(updatedProfile\)/);
  assert.match(profileView, /changes\.avatar_url = avatarUrl/);
  assert.match(profileView, /profiles\.update\(updatedProfile\)/);
  assert.match(profileView, /profile-avatar-shortcut/);
  assert.match(profileView, /openFilePicker\(photoInput\)/);
  assert.match(profileView, /openForPhoto\(file\)/);
  assert.match(profileData, /bus\.emit\('profile', profile\)/);
  assert.match(profileData, /cover: safePublicText\(row\.cover\) \|\| safePublicText\(row\.cover_url\)/);
  assert.match(settings, /bus\.on\('profile'/);
  assert.match(settings, /nova-profile-photo-button/);
  assert.match(settings, /openFilePicker\(this\.photoShortcutInput\)/);
  assert.match(main, /openProfilePhoto: file =>[\s\S]*view\.openForPhoto\(file\)/);
  assert.match(migration, /on conflict \(id\) do update set public = true/i);
  assert.match(migration, /\(storage\.foldername\(name\)\)\[2\] = auth\.uid\(\)::text/);
  assert.match(repair, /mw_profile_avatar_insert/);
});

test('profile edit saves blank bios as strings and preserves unchanged usernames', () => {
  const profileView = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const strings = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(profileView, /const normalizedBio = String\(bio\.value \?\? ''\)\.trim\(\)/);
  assert.match(profileView, /const changes = \{ display_name: name\.value\.trim\(\), bio: normalizedBio \}/);
  assert.match(profileView, /if \(usernameChanged\) changes\.username = normalizedHandle/);
  assert.match(profileView, /if \(usernameChanged && !\(await usernameAvailable\(sb, normalizedHandle, auth\.userId\)\)\)/);
  assert.match(profileView, /error\?\.code \|\| ''\) === '23502'/);
  assert.match(profileView, /typeof row\.bio === 'string' \? profileText\(row\.bio\)/);
  assert.match(profileView, /this\.profile = \{ \.\.\.\(this\.profile \|\| \{\}\), \.\.\.updatedProfile \}/);
  assert.match(strings, /profileRequiredFieldFailed: 'A required profile field/);
  assert.match(strings, /profileRequiredFieldFailed: 'Sehemu inayohitajika ya wasifu/);
});

test('media picker detects device file extensions and signatures when MIME types are missing', async () => {
  assert.deepEqual(mediaInfo({ name: 'camera.HEIC', type: '' }), { kind: 'image', type: 'image/heic', extension: 'heic' });
  assert.deepEqual(mediaInfo({ name: 'clip.MOV', type: 'application/octet-stream' }), { kind: 'video', type: 'video/quicktime', extension: 'mov' });
  const png = new Blob([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]);
  Object.defineProperty(png, 'name', { value: 'camera-file' });
  assert.deepEqual(await identifyMediaFile(png), { kind: 'image', type: 'image/png', extension: 'png' });
  const heic = new Blob([new TextEncoder().encode('0000ftypheix0000')]);
  Object.defineProperty(heic, 'name', { value: 'camera-file' });
  assert.deepEqual(await identifyMediaFile(heic), { kind: 'image', type: 'image/heic', extension: 'heic' });
  let clicked = false;
  openFilePicker({ showPicker() { throw new Error('Unsupported in this WebView.'); }, click() { clicked = true; } });
  assert.equal(clicked, true);
});

test('compose previews video frames, retries transient uploads, and keeps network errors user-friendly', () => {
  const compose = readFileSync(new URL('../milkyway/app/ui/compose-sheet.js', import.meta.url), 'utf8');
  const optimizer = readFileSync(new URL('../milkyway/app/core/media-optimizer.js', import.meta.url), 'utf8');
  const i18n = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(compose, /identifyMediaFile\(file\)/);
  assert.match(compose, /contentType: info\.type/);
  assert.match(compose, /autoplay: true, loop: true, playsinline: true, muted: true, preload: 'auto'/);
  assert.match(compose, /createVideoPreview\(entry\.file\)/);
  assert.match(compose, /openFilePicker\(input\)/);
  assert.match(compose, /const attempts = storagePath \? 1 : 3/);
  assert.match(compose, /retryableStorageError\(error\)/);
  assert.match(compose, /bucket\.upload\(path, file, \{/);
  assert.match(compose, /return t\('postNetworkFailed'\)/);
  assert.doesNotMatch(compose, /postNetworkFailed'\)\} \(\$\{phase\}\): \$\{message/);
  assert.match(i18n, /postUploadRetrying: 'The upload was interrupted\. Retrying/);
  assert.match(i18n, /Upakiaji umekatizwa\. Inajaribu tena/);
  assert.match(i18n, /tap Publish to retry; your caption and selected media are still here/);
  assert.match(i18n, /uguse Chapisha kujaribu tena; maelezo na media ulizochagua bado vipo/);
  assert.match(optimizer, /decodeImage\(file\)/);
  assert.match(optimizer, /isHeic/);
  assert.match(optimizer, /video\.videoWidth > 4096 \|\| video\.videoHeight > 4096/);
  assert.match(optimizer, /messageerror/);
  assert.match(optimizer, /Timed out while preparing the selected photo/);
});

test('DM room cleanup RPC is installed and token issuance avoids cleanup management calls', () => {
  const cleanupMigration = readFileSync(new URL('../supabase/migrations/20261127_milkyway_room_cleanup_enqueue_schema_cache.sql', import.meta.url), 'utf8');
  const cleanupRepair = readFileSync(new URL('../supabase/migrations/20261128_milkyway_room_cleanup_enqueue_repair.sql', import.meta.url), 'utf8');
  const dmRoomsMigration = readFileSync(new URL('../supabase/migrations/20261213_milkyway_dm_livekit_rooms.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const callApi = readFileSync(new URL('../api/milkyway-call.js', import.meta.url), 'utf8');
  const livekit = readFileSync(new URL('../api/_lib/livekit.js', import.meta.url), 'utf8');
  assert.match(cleanupMigration, /create or replace function public\.mw_room_cleanup_enqueue\(p_room_name text\)/i);
  assert.match(cleanupMigration, /grant execute on function public\.mw_room_cleanup_enqueue\(text\) to authenticated/i);
  assert.match(cleanupMigration, /notify pgrst, 'reload schema'/i);
  assert.match(cleanupRepair, /create or replace function public\.mw_room_cleanup_enqueue\(p_room_name text\)/i);
  assert.match(cleanupRepair, /notify pgrst, 'reload schema'/i);
  assert.match(repair, /create or replace function public\.mw_room_cleanup_enqueue\(p_room_name text\)/i);
  assert.match(dmRoomsMigration, /dm-call-\[a-f0-9\]/);
  assert.match(dmRoomsMigration, /room_users\[1\]::uuid < room_users\[2\]::uuid/);
  assert.match(repair, /supabase\/migrations\/20261213_milkyway_dm_livekit_rooms\.sql/);
  assert.match(repair, /room_users\[1\]::uuid < room_users\[2\]::uuid/);
  assert.doesNotMatch(callApi, /retryRoomCleanups/);
  assert.match(callApi, /closeRoom\(ctx, oldRoom, \{ immediate: false \}\)/);
  assert.match(callApi, /closeRoom\(ctx, dmRoomName\(call\), \{ immediate: false \}\)/);
  assert.match(livekit, /if \(!immediate\) return false/);
});

test('LiveKit access tokens are pinned to the expected room and server across fallbacks', () => {
  const claims = Buffer.from(JSON.stringify({ sub: A, video: { room: 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', roomJoin: true } })).toString('base64url');
  const access = {
    token: `header.${claims}.signature`,
    roomName: 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    serverUrl: 'wss://live.example.test',
  };
  assert.equal(assertRoomAccess(access, access.roomName, 'wss://live.example.test/'), access);
  assert.equal(assertRoomAccess(access, access.roomName, '', A), access);
  assert.throws(() => assertRoomAccess(access, 'mw-video-live-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'), /different room/);
  assert.throws(() => assertRoomAccess(access, access.roomName, 'wss://other.example.test'), /different server/);
  assert.throws(() => assertRoomAccess(access, access.roomName, '', B), /different participant/);
});

test('LIVE and DM calls keep LiveKit default ICE and retry only in their assigned room', () => {
  const liveSession = readFileSync(new URL('../milkyway/app/ui/live-session.js', import.meta.url), 'utf8');
  const callView = readFileSync(new URL('../milkyway/app/ui/call-view.js', import.meta.url), 'utf8');
  assert.match(liveSession, /assertRoomAccess\(payload, live\.room\)/);
  assert.match(liveSession, /assertRoomAccess\(fresh, this\.live\.room, token\.serverUrl\)/);
  assert.match(liveSession, /\.on\(RoomEvent\.Reconnecting/);
  assert.match(liveSession, /async reconnect\(\)/);
  assert.match(callView, /assertRoomAccess\(retry, roomName, access\.serverUrl\)/);
  assert.match(callView, /RoomEvent\.Reconnecting/);
  assert.match(callView, /this\.#showConnectionError\(new Error\(`LiveKit disconnected/);
  assert.doesNotMatch(liveSession + callView, /iceServers\s*:/);
});

test('feed videos use tap-to-show scrubbers and post photos pinch to zoom', () => {
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const pager = readFileSync(new URL('../milkyway/app/ui/pager.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  assert.match(feed, /class: 'video-seek', type: 'range'/);
  assert.match(feed, /video\.currentTime = video\.duration \* Number\(seek\.value\) \/ 1000/);
  assert.match(feed, /this\.#showVideoControls\(slide\)/);
  assert.match(feed, /}, 2600\)/);
  assert.doesNotMatch(feed, /video-seek-btn|currentTime \+ seconds/);
  assert.match(styles, /\.slide\.controls-visible \.video-controls/);
  assert.doesNotMatch(styles, /\.video-controls \{[^}]*backdrop-filter/);
  assert.match(feed, /media\.addEventListener\('pointerdown'/);
  assert.match(feed, /Math\.min\(4, imagePinch\.scale/);
  assert.match(pager, /event\.isPrimary === false/);
  assert.match(pager, /\.image-zoomed/);
  assert.match(viewer, /pointerdown/);
  assert.match(viewer, /this\.#pointerDistance\(\)/);
  assert.match(viewer, /Math\.min\(4,/);
  assert.match(viewer, /this\.image\.style\.scale/);
  assert.match(viewer, /this\.image\.style\.translate/);
  assert.match(styles, /\.pv-media\.has-image \{ touch-action: none; \}/);
});

test('LIVE guest stage grants publisher permissions and renders allocated guest seats', () => {
  const roomApi = readFileSync(new URL('../api/milkyway-live-room.js', import.meta.url), 'utf8');
  const tokenApi = readFileSync(new URL('../api/milkyway-livekit-token.js', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const liveControls = readFileSync(new URL('../milkyway/app/ui/live-controls.js', import.meta.url), 'utf8');
  const liveSession = readFileSync(new URL('../milkyway/app/ui/live-session.js', import.meta.url), 'utf8');
  const seatAllocation = readFileSync(new URL('../supabase/migrations/20261205_milkyway_live_guest_seat_allocation.sql', import.meta.url), 'utf8');
  assert.match(roomApi, /setPublish\(room\.roomName, userId, true, room\.audio, ctx\.env\)/);
  assert.match(roomApi, /canPublish: sources\.length > 0, canPublishData: true, canPublishSources: sources/);
  assert.match(tokenApi, /const approvedGuest = !isHost && member\?\.state === 'speaker'/);
  assert.doesNotMatch(tokenApi, /body\.stage === true[\s\S]*member\?\.state === 'speaker'/);
  assert.match(tokenApi, /approvedGuest \? \(audio \? \(member\.host_muted \? \[\] : \[MIC\]\) : \(member\.host_muted \? \[CAMERA\] : \[CAMERA, MIC\]\)\)/);
  const stageButton = liveView.match(/function paintStageButton\(slide, session\) \{([\s\S]*?)\n\}/)?.[1] || '';
  assert.match(stageButton, /r\.stageBtn\.disabled = stage === 'joining' \|\| !!session\.stageAction/);
  assert.match(stageButton, /session\.settings\.admission === 'broadcast' \|\| session\.settings\.allowRequests === false/);
  assert.match(liveView, /const guestSeats = settings\.showGuestSlots[\s\S]*data-seat/);
  assert.match(liveView, /h\('option', \{ value: 'approval' \}, t\('admissionApproval'\)\)[\s\S]*h\('option', \{ value: 'open' \}, t\('admissionDirect'\)\)/);
  assert.match(liveControls, /segmented\('lcAdmission', \[\['approval', t\('admissionApproval'\)\], \['open', t\('admissionDirect'\)\]/);
  assert.match(roomApi, /settings\.admission === 'open'[\s\S]*mw_live_room_allocate_guest_seat/);
  assert.match(seatAllocation, /for update[\s\S]*seated_count >= seat_limit[\s\S]*state = 'speaker'/i);
  assert.match(liveControls, /toggleRow\(t\('showGuestSlots'\)/);
  assert.match(liveSession, /adaptiveStream: true,[\s\S]*dynacast: true,[\s\S]*publishDefaults:/);
  assert.match(liveSession, /if \(this\.mode === 'video'\) \{\s*await lp\.setCameraEnabled\(true/);
  assert.match(liveSession, /if \(track\.kind !== Track\.Kind\.Video\) return/);
  assert.match(liveSession, /element\.autoplay = true/);
  const publish = liveSession.match(/async #publish\(\) \{([\s\S]*?)\n  \}/)?.[1] || '';
  assert.ok(publish.indexOf('setCameraEnabled') >= 0 && publish.indexOf('setCameraEnabled') < publish.indexOf('#enableMicrophone'));
  assert.match(publish, /catch \(error\) \{ this\.emit\('error', error\); \}/);
  assert.match(liveSession, /room: live\.room, roomName: live\.room/);
  assert.match(tokenApi, /roomName: room/);
  assert.match(liveView, /r\.stage\.replaceChildren\(r\.stageBackdrop, element\)/);
  assert.match(liveView, /element\.readyState >= 2 && element\.videoWidth > 0/);
  assert.match(liveSession, /static warm\(live\)/);
});

test('LIVE hidden-tab lifecycle rests viewers and preserves active hosts for return', () => {
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const config = readFileSync(new URL('../milkyway/app/config.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(config, /viewerHiddenGraceMs: 60_000/);
  assert.match(config, /hostHiddenGraceMs: 60_000/);
  assert.match(config, /hostIdleGraceMs: 300_000/);
  assert.match(liveView, /document\.addEventListener\('visibilitychange'/);
  assert.match(liveView, /window\.addEventListener\('blur'/);
  assert.match(liveView, /slide\.classList\.add\('resting'\)/);
  assert.match(liveView, /setTimeout\(\(\) => \{[\s\S]*this\.#leave\(\);[\s\S]*VIEWER_HIDDEN_GRACE_MS/);
  assert.doesNotMatch(liveView, /HOST_HIDDEN_GRACE_MS|hostHiddenTimer/);
  assert.match(liveView, /class: 'active-session-bar live-return-bar'/);
  assert.match(liveView, /window\.addEventListener\('pageshow', onHostPageShow\)/);
  assert.match(liveView, /if \(hostInactive\(\) \|\| minimized\)/);
  assert.match(liveView, /if \(act === 'minimize'\) minimizeStage\(\)/);
  assert.match(liveView, /HOST_IDLE_GRACE_MS/);
  assert.match(liveView, /const localLeave = session\.leave\(\);[\s\S]*session\.end\(\)\.catch[\s\S]*endSession\(room\)\.catch[\s\S]*await localLeave/);
  assert.match(liveView, /removeEventListener\('visibilitychange', onHostVisibility\)/);
  assert.match(css, /\.live-resting-art svg/);
  assert.match(css, /--mw-live-rest-image/);
  assert.match(index, /app\/app\.css\?v=39/);
  assert.match(worker, /milkyway-v260-live-settings-video-publish/);
  assert.match(worker, /app\/app\.css\?v=39/);
});

test('LIVE directory handles missing and empty session tables without swallowing other errors', async () => {
  const net = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const studio = readFileSync(new URL('../milkyway/app/ui/studio-view.js', import.meta.url), 'utf8');
  const followers = readFileSync(new URL('../milkyway/app/ui/followers-view.js', import.meta.url), 'utf8');
  assert.match(net, /export const isMissingTable = \(error, table\) =>/);
  assert.match(net, /message\.includes\(name\)[\s\S]*42P01[\s\S]*PGRST205/);
  assert.match(studio, /isMissingTable\(liveResult\.error, 'mw_video_live_sessions'\)/);
  assert.match(studio, /isMissingTable\(error, 'mw_video_live_sessions'\)/);
  assert.match(followers, /!isMissingTable\(liveResult\?\.error, 'mw_video_live_sessions'\)/);

  const originalFetch = globalThis.fetch;
  const readDirectory = async response => {
    globalThis.fetch = async input => {
      if (String(input).includes('/rest/v1/mw_video_live_sessions?')) return response;
      throw new Error(`Unexpected LIVE directory request: ${input}`);
    };
    let status = 200, payload;
    const result = {
      headersSent: false,
      setHeader() { return result; },
      status(code) { status = code; return result; },
      json(value) { payload = value; result.headersSent = true; return result; },
    };
    await liveRoom({
      method: 'GET',
      headers: { authorization: '', apikey: 'test-public-key' },
      query: { action: 'lives' },
      body: {},
    }, result);
    return { status, payload };
  };
  try {
    const missing = await readDirectory(new Response(JSON.stringify({
      code: 'PGRST205',
      message: "Could not find the table 'public.mw_video_live_sessions' in the schema cache",
    }), { status: 404 }));
    assert.equal(missing.status, 200);
    assert.deepEqual(missing.payload, { sessions: [], verified: false });

    const empty = await readDirectory(new Response('[]', { status: 200 }));
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.payload, { sessions: [], verified: false });

    const denied = await readDirectory(new Response(JSON.stringify({ message: 'permission denied' }), { status: 403 }));
    assert.equal(denied.status, 403);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LIVE settings persist guest slots and featured host backgrounds with schema repair', async () => {
  const hostId = A;
  const room = 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const originalFetch = globalThis.fetch;
  const saved = [];
  globalThis.fetch = async (input, init = {}) => {
    const address = String(input);
    if (address.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: hostId }), { status: 200 });
    if (address.includes('/mw_video_live_sessions?')) return new Response(JSON.stringify([{ id: P(1), host_id: hostId, is_live: true, title: 'Test' }]), { status: 200 });
    if (address.includes('/mw_live_room_settings?room_name=') && init.method !== 'POST') return new Response(JSON.stringify([{ settings: { layout: 9 } }]), { status: 200 });
    if (address.includes('/mw_live_room_settings?on_conflict=')) {
      saved.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected LIVE settings request: ${address}`);
  };
  const callSettings = async body => {
    let status = 200, payload;
    const response = { headersSent: false, setHeader() { return response; }, status(code) { status = code; return response; }, json(value) { payload = value; response.headersSent = true; return response; } };
    await liveRoom({ method: 'POST', headers: { authorization: 'Bearer test-token', apikey: 'test-public-key' }, query: {}, body: { action: 'settings', room, ...body } }, response);
    return { status, payload };
  };
  try {
    const result = await callSettings({
      layout: 12, showGuestSlots: true, layoutStyle: 'featured', hostBackground: 'https://example.test/backdrop.mp4',
      hostBackgroundKind: 'video', whoCanJoin: 'friends', autoAcceptRequests: false,
    });
    assert.equal(result.status, 200);
    assert.equal(saved[0].settings.layout, 9, 'the room allows at most eight guest seats');
    assert.equal(saved[0].settings.showGuestSlots, true);
    assert.equal(saved[0].settings.layoutStyle, 'featured');
    assert.equal(saved[0].settings.hostBackground, 'https://example.test/backdrop.mp4');
    assert.equal(saved[0].settings.hostBackgroundKind, 'video');
    assert.equal(saved[0].guest_layout, 9);
    assert.equal(saved[0].auto_accept_requests, false);
    assert.equal(saved[0].who_can_join, 'friends');
    assert.equal(saved[0].settings.whoCanJoin, 'friends');
    assert.equal((await callSettings({ whoCanJoin: 'everyone', autoAcceptRequests: true })).status, 200);
    assert.equal(saved[1].auto_accept_requests, true);
    assert.equal(saved[1].who_can_join, 'everyone');
    assert.equal(saved[1].settings.admission, 'open');
    assert.equal((await callSettings({ hostBackground: 'http://example.test/backdrop.mp4' })).status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const migration = readFileSync(new URL('../supabase/migrations/20261117_milkyway_live_settings_host_id.sql', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  assert.match(migration, /add column if not exists host_id uuid/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
  assert.match(liveView, /dataset\.layout = layoutStyle/);
  assert.match(liveView, /live-host-background/);
  assert.match(css, /grid-template-columns: minmax\(0, 2\.2fr\) minmax\(52px, \.8fr\)/);
});

test('LIVE settings tolerate missing tables and map typed and legacy settings', async () => {
  const missing = await loadLiveSettingsState({
    rest: async () => {
      const error = new Error("Could not find the table 'public.mw_live_room_settings' in the schema cache");
      error.code = 'PGRST205';
      throw error;
    },
  }, 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(missing.available, false);
  assert.equal(missing.settings.layout, 9);

  const typed = await loadLiveSettingsState({
    rest: async () => [{
      settings: { layout: 3, admission: 'approval' },
      room_id: P(1),
      guest_layout: 5,
      auto_accept_requests: true,
      who_can_join: 'everyone',
    }],
  }, 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(typed.available, true);
  assert.equal(typed.settings.layout, 5);
  assert.equal(typed.settings.admission, 'open');
  assert.equal(typed.settings.whoCanJoin, 'everyone');

  const legacyCalls = [];
  const legacy = await loadLiveSettingsState({
    rest: async path => {
      legacyCalls.push(path);
      if (path.includes('room_id,guest_layout')) {
        const error = new Error('column mw_live_room_settings.room_id does not exist');
        error.code = '42703';
        throw error;
      }
      return [{ settings: { layout: 4, admission: 'open' } }];
    },
  }, 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(legacy.available, true);
  assert.equal(legacy.settings.layout, 4);
  assert.equal(legacy.settings.autoAcceptRequests, true);
  assert.equal(legacy.settings.whoCanJoin, 'everyone');
  assert.equal(legacyCalls.length, 2);

  const migration = readFileSync(new URL('../supabase/migrations/20261222_milkyway_live_room_settings_columns.sql', import.meta.url), 'utf8');
  for (const column of ['room_name', 'room_id', 'host_id', 'guest_layout', 'auto_accept_requests', 'who_can_join', 'updated_at']) {
    assert.match(migration, new RegExp(`\\b${column}\\b`, 'i'));
  }
  assert.match(migration, /create table if not exists public\.mw_live_room_settings/i);
  assert.match(migration, /alter column guest_layout type integer using case[\s\S]*guest_layout::text::integer/i);
  assert.match(migration, /alter column auto_accept_requests type boolean using/i);
  assert.match(migration, /alter column who_can_join type text using/i);
  assert.ok(migration.indexOf('drop policy if exists mw_live_settings_host') < migration.indexOf('alter column host_id type uuid'));
  assert.match(migration, /mw_live_settings_read[\s\S]*for select to authenticated/i);
  assert.match(migration, /mw_live_settings_host[\s\S]*for all to authenticated/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
});

test('composer and post viewer support client-assisted photo slideshows with optional audio', () => {
  const compose = readFileSync(new URL('../milkyway/app/ui/compose-sheet.js', import.meta.url), 'utf8');
  const optimizer = readFileSync(new URL('../milkyway/app/core/media-optimizer.js', import.meta.url), 'utf8');
  const imageOptimizer = readFileSync(new URL('../milkyway/app/core/media-image.js', import.meta.url), 'utf8');
  const feedView = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const mediaMigration = readFileSync(new URL('../supabase/migrations/20261119_milkyway_media_previews.sql', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const transitions = readFileSync(new URL('../supabase/migrations/20261118_milkyway_slideshow_transitions.sql', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const giftTray = readFileSync(new URL('../milkyway/app/ui/gift-tray.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261117_milkyway_post_slideshows.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  assert.match(compose, /multiple:\s*true/);
  assert.match(compose, /MAX_PHOTOS = 8/);
  assert.match(compose, /createImageBitmap/);
  assert.match(compose, /value: 'page'.*stylePage/);
  assert.match(compose, /value: 'slide'.*styleSlide/);
  assert.match(compose, /media_items:\s*mediaItems,[\s\S]*audio_url,[\s\S]*slideshow_style/);
  assert.match(compose, /media_preview_items:\s*mediaPreviewItems/);
  assert.match(compose, /optimizeImage\(file\)/);
  assert.match(compose, /createVideoPreview\(videoFile\)/);
  assert.match(imageOptimizer, /MAX_IMAGE_EDGE = 2048/);
  assert.match(imageOptimizer, /PREVIEW_EDGE = 640/);
  assert.match(imageOptimizer, /fullBlob\.size < file\.size/);
  assert.match(optimizer, /video\.removeAttribute\('src'\)/);
  assert.match(feedView, /post\.media\.previewItems\?\.\[0\]/);
  assert.match(feedView, /: 'lazy'/);
  assert.match(mediaMigration, /add column if not exists media_preview_items jsonb not null default '\[\]'::jsonb/i);
  assert.match(mediaMigration, /notify pgrst, 'reload schema'/i);
  assert.match(viewer, /#stepImage\(delta\)/);
  assert.match(viewer, /#renderSoundtrack\(post\)/);
  assert.match(viewer, /#toggleSlideshow/);
  assert.match(viewer, /#preloadImages\(items, index\)/);
  assert.match(viewer, /preloaded\?\.decode\?\.\(\)/);
  assert.match(styles, /pv-image-page[\s\S]*@keyframes pvPageTurn/);
  assert.match(styles, /pv-image-slide[\s\S]*@keyframes pvSlide/);
  assert.match(profile, /PROFILE_POST_OPTIONAL = \['scheduled_at', 'slideshow_style', 'audio_url', 'media_items', 'media_preview_items'\]/);
  assert.match(profile, /media_preview_items/);
  assert.match(migration, /add column if not exists media_items jsonb/i);
  assert.match(migration, /add column if not exists audio_url text/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
  assert.match(transitions, /'fade', 'zoom', 'cinema', 'page', 'slide'/);
  assert.match(transitions, /validate constraint mw_posts_slideshow_style_check/i);
  assert.match(repair, /supabase\/migrations\/20261118_milkyway_slideshow_transitions\.sql/);
  assert.match(repair, /supabase\/migrations\/20261117_milkyway_post_slideshows.sql/);
  assert.match(liveView, /data-act': 'gift'[\s\S]*html: icon\.gift/);
  assert.match(liveView, /openGifts\(\{ room: live\.room, to: live\.host, session: this\.session \}\)/);
  assert.match(giftTray, /target\.session\.gift\(key\)/);
  assert.match(giftTray, /this\.sendButton = h\('button'.*t\('send'\)/);
  assert.match(giftTray, /open\(target\) \{[\s\S]*this\.sheet\.open\(\)/);
  assert.doesNotMatch(giftTray.match(/open\(target\) \{([\s\S]*?)\n  \}/)?.[1] || '', /ensureWalletProfile/);
  assert.match(giftTray, /#sendSelected\(\)[\s\S]*ensureWalletProfile/);
  assert.match(giftTray, /topUpPrompt.*hidden: true/);
  assert.match(giftTray, /error\?\.status === 402[\s\S]*topUpPrompt\.hidden = false/);
  assert.match(giftTray, /#select\(button\.dataset\.gift\)/);
});

test('post publishing migration and errors cover slideshow schema and network failures', () => {
  const compose = readFileSync(new URL('../milkyway/app/ui/compose-sheet.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261117_milkyway_post_slideshows.sql', import.meta.url), 'utf8');
  const publishMigration = readFileSync(new URL('../supabase/migrations/20261129_milkyway_post_publish_permissions.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  assert.match(migration, /add column if not exists media_items jsonb not null default '\[\]'::jsonb/i);
  assert.match(migration, /add column if not exists audio_url text/i);
  assert.match(migration, /add column if not exists slideshow_style text not null default 'fade'/i);
  assert.match(migration, /validate constraint mw_posts_slideshow_style_check/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
  assert.match(repair, /supabase\/migrations\/20261117_milkyway_post_slideshows\.sql/);
  assert.match(publishMigration, /grant insert \([\s\S]*scheduled_at[\s\S]*?\)\s*on public\.mw_posts to authenticated/i);
  assert.match(publishMigration, /create policy mw_posts_insert_own[\s\S]*author_id = \(select auth\.uid\(\)\)/i);
  assert.match(publishMigration, /coalesce\(\(to_jsonb\(profile\)->>'is_banned'\)::boolean, false\)/i);
  assert.match(repair, /supabase\/migrations\/20261129_milkyway_post_publish_permissions\.sql/);
  assert.match(compose, /\.select\('id,author_id,created_at'\)\.single\(\)/);
  assert.match(compose, /if \(!savedPost\?\.id \|\| savedPost\.author_id !== auth\.userId\)/);
  assert.match(compose, /const failedPhase = error\?\.publishPhase \|\| phase/);
  assert.match(compose, /postNetworkFailed/);
  assert.match(compose, /postSchemaFailed/);
  assert.match(compose, /console\.error\('\[compose\] post publication failed'/);
});

test('app shell has no render-blocking scripts and loads the core as a module', () => {
  const html = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map(match => match[1]);
  assert.ok(scripts.length >= 1);
  for (const attrs of scripts) assert.match(attrs, /type="module"/, 'every script is a deferred ES module');
  assert.match(html, /app\/main\.js/);
  assert.doesNotMatch(html, /supabase-js|livekit-client/, 'SDKs load lazily, never from the shell');
});

test('Explore video tiles fall back to extracted frames and retain a dark creator placeholder', () => {
  const discovery = readFileSync(new URL('../milkyway/app/ui/discovery-view.js', import.meta.url), 'utf8');
  const media = readFileSync(new URL('../milkyway/app/core/media.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  assert.match(discovery, /extractVideoThumbnail\(media\.url\)/);
  assert.match(discovery, /media\?\.previewItems\?\.\[0\]/);
  assert.match(discovery, /mediaKind\(post\) === 'video'/);
  assert.match(discovery, /class:\s*'explore-post-author'/);
  assert.match(media, /video\.crossOrigin = 'anonymous'/);
  assert.match(media, /context\.drawImage\(video/);
  assert.match(media, /canvas\.toDataURL\('image\/jpeg'/);
  assert.match(styles, /\.explore-post\.is-video-fallback/);
  assert.match(styles, /\.explore-post\.is-video::after/);
  assert.match(styles, /\.explore-post-author/);
});

test('bottom navigation opens Explore discovery and keeps LIVE reachable outside the nav', () => {
  const html = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const navigation = html.match(/<nav class="bottombar"[\s\S]*?<\/nav>/)?.[0] || '';
  assert.match(navigation, /data-nav="home"[\s\S]*data-nav="explore"/);
  assert.doesNotMatch(navigation, /data-nav="live"/);
  assert.match(navigation, /data-nav="explore"[\s\S]*data-i18n="explore">Explore/);
  assert.match(html, /id="exploreView"/);

  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const discovery = readFileSync(new URL('../milkyway/app/ui/discovery-view.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../milkyway/app/ui/settings-view.js', import.meta.url), 'utf8');
  const serviceWorker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(main, /else if \(nav === 'explore'\) showExplore\(\)/);
  assert.match(main, /function showExplore\(\)[\s\S]*discoveryView\(\)\.then/);
  assert.match(discovery, /searchPeople\(query, \{ recent: query\.length < 2 \}\)/);
  assert.match(discovery, /searchPeople\('', \{ recent: true \}\)/);
  assert.match(discovery, /HASHTAG/);
  assert.match(discovery, /post\.media\?\.audioUrl/);
  assert.match(discovery, /action: 'page'/);
  assert.match(settings, /querySelector\('#liveEntry'\)/);
  assert.match(serviceWorker, /app\/ui\/discovery-view\.js/);
});

test('homepage APK download is a native static-file link', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /id="appDownload" href="\/MilkyWay\.apk" download="MilkyWay\.apk"/);
  assert.doesNotMatch(html, /apk-link\.js/);
  const build = readFileSync(new URL('./build-cloudflare.mjs', import.meta.url), 'utf8');
  assert.match(build, /copyFileSync\(join\(downloads, 'MilkyWay\.apk'\), join\(out, 'MilkyWay\.apk'\)\)/);
  assert.match(build, /url: versionedApkUrl, apk: versionedApkUrl/);
  assert.match(build, /const homepage = join\(out, 'index\.html'\)/);
  assert.match(build, /versionedApkUrl\}"/);
  assert.match(build, /Accept-Ranges: bytes/);
  assert.match(build, /\/MilkyWay\.apk\n  Content-Type: application\/vnd\.android\.package-archive\n  Content-Disposition: attachment; filename="MilkyWay\.apk"\n  Accept-Ranges: bytes\n  Cache-Control: no-cache, no-transform/);
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /app\.get\('\/MilkyWay\.apk'.*sendFile/);
  assert.match(server, /'Content-Type': 'application\/vnd\.android\.package-archive'/);
});

test('homepage navigation contains site links, language selection, and app downloads', () => {
  const homepage = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const serviceWorker = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const menu = /<ul class="links" id="navLinks"[^>]*>([\s\S]*?)<\/ul>/.exec(homepage)?.[1] || '';
  assert.doesNotMatch(homepage, /location\.replace\('\/milkyway\//);
  assert.ok(menu, 'the main navigation menu exists');
  for (const item of ['navHome', 'navServices', 'navProjects', 'navAbout', 'navLeadership', 'navNews', 'navArts', 'navMedia', 'navRequest', 'navContact', 'navApp']) {
    assert.ok(menu.includes(`data-i18n="${item}"`), `${item} is inside the menu`);
  }
  assert.match(menu, /id="languageSelect"/);
  assert.match(menu, /id="appOpen" href="\/milkyway\/"/);
  assert.match(menu, /id="appDownload" href="\/MilkyWay\.apk" download="MilkyWay\.apk"/);
  assert.doesNotMatch(homepage, /mobile-apk-download/);
  assert.match(homepage, /\.links \{ max-height: calc\(100vh - 100px\); overflow-y: auto/);
  assert.match(serviceWorker, /version: 'v14'/);
});

test('share sheets fit the screen and support native sharing or copy fallback', () => {
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const live = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const share = readFileSync(new URL('../milkyway/app/ui/share-sheet.js', import.meta.url), 'utf8');
  const sheet = readFileSync(new URL('../milkyway/app/ui/sheet.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  for (const source of [feed, viewer, live]) assert.match(source, /openShare\(/);
  assert.match(share, /platformOptions\(current\)/);
  assert.match(share, /https:\/\/wa\.me\/\?text=/);
  assert.match(share, /facebook\.com\/sharer\/sharer\.php/);
  assert.match(share, /https:\/\/t\.me\/share\/url/);
  assert.match(share, /twitter\.com\/intent\/tweet/);
  assert.match(share, /sms:\?body=/);
  for (const platform of ['WhatsApp', 'Facebook', 'Telegram', 'X', 'sms']) assert.match(share, new RegExp(platform, 'i'));
  assert.match(share, /share-option/);
  assert.match(share, /capacitor\.Plugins\?\.Share \|\| capacitor\.registerPlugin\?\.\('Share'\)/);
  assert.match(share, /plugin\.share\(\{ \.\.\.data, dialogTitle: t\('share'\) \}\)/);
  assert.match(share, /navigator\.canShare/);
  assert.match(share, /result = navigator\.share\(data\)/);
  assert.match(share, /native\.addEventListener\('click', \(\) => shareWithDevice\(tray\)\)/);
  assert.match(share, /navigator\.clipboard\?\.writeText/);
  assert.match(share, /document\.execCommand\('copy'\)/);
  assert.match(share, /autoFocus: false/);
  assert.match(sheet, /if \(this\.autoFocus\)/);
  assert.match(sheet, /constructor\(\{ title = '', className = '', onClose, autoFocus = true \}/);
  assert.match(styles, /\.share-sheet/);
  assert.match(feed, /mediaPlaceholder\(t\('imageUnavailable'\)\)/);
  assert.match(feed, /video\.addEventListener\('error'/);
  assert.match(viewer, /video\.addEventListener\('error'/);
  assert.match(viewer, /mediaPlaceholder\(t\('imageUnavailable'\)\)/);
  assert.match(styles, /\.media-missing-icon/);
});

test('LIVE settings schema and follower post notifications have an idempotent Realtime migration', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261117_milkyway_live_settings_and_post_notifications.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const notifications = readFileSync(new URL('../milkyway/app/data/post-notifications.js', import.meta.url), 'utf8');
  const entry = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  assert.match(migration, /add column if not exists settings jsonb not null default '\{\}'::jsonb/i);
  assert.match(migration, /having count\(distinct host_id\) = 1/i);
  assert.match(migration, /create policy mw_live_settings_host[\s\S]*mw_is_live_host\(room_name\)[\s\S]*host_id = auth\.uid\(\)/i);
  assert.match(migration, /create table if not exists public\.mw_post_notifications/i);
  assert.match(migration, /create trigger mw_posts_notify_followers/i);
  assert.match(migration, /follow\.following_id::text = new\.author_id::text/i);
  assert.match(migration, /recipient_id = auth\.uid\(\)/i);
  assert.match(migration, /alter publication supabase_realtime add table public\.mw_post_notifications/i);
  assert.match(migration, /notify pgrst, 'reload schema'/i);
  assert.match(repair, /supabase\/migrations\/20261117_milkyway_live_settings_and_post_notifications\.sql/);
  assert.match(notifications, /table: 'mw_post_notifications'/);
  assert.match(notifications, /filter: `recipient_id=eq\.\$\{currentRecipient\}`/);
  assert.match(entry, /import\('\.\/data\/post-notifications\.js'\)/);
});

test('LIVE room table privileges are granted to authenticated users and limited to active rooms by RLS', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261125_milkyway_live_room_rls.sql', import.meta.url), 'utf8');
  const requestMigration = readFileSync(new URL('../supabase/migrations/20261130_milkyway_live_member_request_rls.sql', import.meta.url), 'utf8');
  const requestRpc = readFileSync(new URL('../supabase/migrations/20261130_milkyway_live_guest_request_rpc.sql', import.meta.url), 'utf8');
  const requestRpcUuidFix = readFileSync(new URL('../supabase/migrations/20261201_milkyway_live_guest_request_uuid_fix.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const roomApi = readFileSync(new URL('../api/milkyway-live-room.js', import.meta.url), 'utf8');
  assert.match(migration, /grant select, insert, update, delete[\s\S]*mw_live_room_settings, public\.mw_live_room_members, public\.mw_live_room_messages[\s\S]*to authenticated/i);
  assert.match(migration, /create or replace function public\.mw_live_room_is_active\(room text\)[\s\S]*session\.is_live is true/i);
  assert.match(migration, /create policy mw_live_members_self[\s\S]*user_id = auth\.uid\(\)[\s\S]*state in \('viewer', 'pending'\)/i);
  assert.match(migration, /create policy mw_live_members_host[\s\S]*mw_live_room_is_active\(room_name\)[\s\S]*mw_is_live_host\(room_name\)/i);
  assert.match(migration, /create policy mw_live_messages_delete_host[\s\S]*for delete to authenticated[\s\S]*mw_is_live_host\(room_name\)/i);
  assert.match(requestMigration, /create policy mw_live_members_self_insert[\s\S]*for insert to authenticated[\s\S]*state in \('viewer', 'pending'\)/i);
  assert.match(requestMigration, /create policy mw_live_members_self_update[\s\S]*for update to authenticated[\s\S]*state in \('viewer', 'pending'\)/i);
  assert.match(requestMigration, /create policy mw_live_members_host_update[\s\S]*for update to authenticated[\s\S]*mw_is_live_host\(room_name\)/i);
  assert.match(requestRpc, /create or replace function public\.mw_live_room_request\([\s\S]*security definer[\s\S]*auth\.uid\(\)[\s\S]*session\.is_live is true[\s\S]*state = 'pending'/i);
  assert.match(requestRpc, /me text := auth\.uid\(\)::text/);
  assert.match(requestRpc, /select session\.host_id::text[\s\S]*if live_host = me/);
  assert.match(requestRpc, /member\.user_id::text = me/);
  assert.match(requestRpc, /room_settings -> 'blockedIds'.*lower\(me\)/);
  assert.match(requestRpc, /p_room_name, me::uuid,/);
  assert.match(requestRpcUuidFix, /me text := auth\.uid\(\)::text/);
  assert.match(requestRpcUuidFix, /member\.user_id::text = me::text/);
  assert.match(requestRpcUuidFix, /session\.host_id::text/);
  assert.match(requestRpcUuidFix, /session\.id::text[\s\S]*into live_host,\s*live_room_id/);
  assert.match(requestRpcUuidFix, /live_host::text = me::text/);
  assert.match(requestRpcUuidFix, /lower\(invite\.user_id_text::text\) = lower\(me::text\)/);
  assert.match(requestRpcUuidFix, /lower\(blocked\.user_id::text\) = lower\(me::text\)/);
  assert.match(requestRpcUuidFix, /room_id, room_name, user_id/);
  assert.match(requestRpcUuidFix, /live_room_id::uuid, p_room_name, me::uuid,/);
  assert.match(requestRpcUuidFix, /notify pgrst, 'reload schema'/i);
  assert.match(requestRpc, /grant execute on function public\.mw_live_room_request\(text, text, text\) to authenticated/i);
  assert.match(roomApi, /ctx\.rpc\('mw_live_room_request', \{[\s\S]*p_room_name: room\.roomName/);
  assert.match(repair, /supabase\/migrations\/20261130_milkyway_live_member_request_rls\.sql/);
  assert.match(repair, /supabase\/migrations\/20261130_milkyway_live_guest_request_rpc\.sql/);
  assert.match(repair, /supabase\/migrations\/20261125_milkyway_live_room_rls\.sql/);
});

test('LIVE host guest requests refresh from member realtime and expose accept and decline actions', () => {
  const liveSession = readFileSync(new URL('../milkyway/app/ui/live-session.js', import.meta.url), 'utf8');
  const controls = readFileSync(new URL('../milkyway/app/ui/live-controls.js', import.meta.url), 'utf8');
  const liveView = readFileSync(new URL('../milkyway/app/ui/live-view.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261202_milkyway_live_member_realtime.sql', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  assert.match(liveSession, /\.on\('postgres_changes',\s*\{[\s\S]*table: 'mw_live_room_members'[\s\S]*filter: `room_name=eq\.\$\{this\.live\.room\}`[\s\S]*this\.#refreshSoon\(\)/);
  assert.match(controls, /openGuests\(\)\s*\{[\s\S]*this\.guestSheet\.open\(\);[\s\S]*this\.session\.refresh\(\)/);
  assert.match(controls, /actionBtn\(t\('accept'\),\s*\(\) => run\(s, 'approve'/);
  assert.match(controls, /actionBtn\(t\('decline'\),\s*\(\) => run\(s, 'reject'/);
  assert.match(liveView, /approve\.addEventListener\('click'[\s\S]*handleRequestAction\(slide, session, 'approve'/);
  assert.match(liveView, /reject\.addEventListener\('click'[\s\S]*handleRequestAction\(slide, session, 'reject'/);
  assert.match(migration, /alter publication supabase_realtime add table public\.mw_live_room_members/i);
  assert.match(repair, /20261202_milkyway_live_member_realtime\.sql/);
});

test('LIVE status degrades cleanly when settings or member tables are missing or inaccessible', async () => {
  const originalFetch = globalThis.fetch;
  const unavailable = [
    { table: 'mw_live_room_members', message: "Could not find the table 'public.mw_live_room_members' in the schema cache", code: 'PGRST205' },
    { table: 'mw_live_room_members', message: 'permission denied for table mw_live_room_members', code: '42501' },
    { table: 'mw_live_room_settings', message: "Could not find the table 'public.mw_live_room_settings' in the schema cache", code: 'PGRST205' },
    { table: 'mw_live_room_settings', message: 'permission denied for table mw_live_room_settings', code: '42501' },
  ];

  try {
    for (const failure of unavailable) {
      globalThis.fetch = async input => {
        const address = String(input);
        if (address.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: B }), { status: 200 });
        if (address.includes('/rest/v1/mw_video_live_sessions?')) {
          return new Response(JSON.stringify([{ host_id: A, scope: 'public', is_live: true }]), { status: 200 });
        }
        if (address.includes('/rest/v1/mw_live_room_settings?') && failure.table === 'mw_live_room_settings') {
          return new Response(JSON.stringify(failure), { status: 404 });
        }
        if (address.includes('/rest/v1/mw_live_room_settings?')) {
          return new Response(JSON.stringify([{ room_name: 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', settings: {} }]), { status: 200 });
        }
        if (address.includes('/rest/v1/mw_live_room_members?') && failure.table === 'mw_live_room_members') {
          return new Response(JSON.stringify(failure), { status: 404 });
        }
        if (address.includes('/rest/v1/mw_live_room_messages?')) return new Response('[]', { status: 200 });
        if (address.includes('/rest/v1/mw_profiles?')) return new Response('[]', { status: 200 });
        if (address.includes('/rest/v1/')) return new Response('[]', { status: 200 });
        throw new Error(`Unexpected LIVE status request: ${address}`);
      };

      let statusCode = 200, payload;
      const response = {
        headersSent: false,
        setHeader() { return response; },
        status(code) { statusCode = code; return response; },
        json(value) { payload = value; response.headersSent = true; return response; },
      };
      await liveRoom({
        method: 'POST',
        headers: { authorization: 'Bearer test-token', apikey: 'test-public-key' },
        query: {},
        body: { room: 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action: 'status' },
      }, response);
      assert.equal(statusCode, 200);
      assert.equal(payload.membersAvailable, failure.table !== 'mw_live_room_members');
      assert.equal(payload.settingsAvailable, failure.table !== 'mw_live_room_settings');
      if (failure.table === 'mw_live_room_members') assert.deepEqual(payload.members, []);
      assert.equal(payload.self.state, 'viewer');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LIVE guest request uses the authenticated request RPC and returns its persisted state', async () => {
  const viewerId = '22222222-2222-4222-8222-222222222222';
  const hostId = '11111111-1111-4111-8111-111111111111';
  const room = 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const originalFetch = globalThis.fetch;
  const rpcCalls = [];
  globalThis.fetch = async (input, init = {}) => {
    const address = String(input);
    if (address.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: viewerId }), { status: 200 });
    if (address.includes('/rest/v1/mw_video_live_sessions?')) {
      return new Response(JSON.stringify([{ host_id: hostId, scope: 'public', is_live: true }]), { status: 200 });
    }
    if (address.includes('/rest/v1/mw_live_room_settings?')) {
      return new Response(JSON.stringify([{ settings: {} }]), { status: 200 });
    }
    if (address.includes('/rest/v1/mw_live_room_members?')) return new Response('[]', { status: 200 });
    if (address.includes('/rest/v1/mw_profiles?')) {
      return new Response(JSON.stringify([{ display_name: 'Viewer', avatar_url: '' }]), { status: 200 });
    }
    if (address.includes('/rest/v1/rpc/')) {
      const body = JSON.parse(init.body || '{}');
      rpcCalls.push({ address, body });
      return new Response(JSON.stringify(address.endsWith('/mw_live_room_request') ? 'pending' : []), { status: 200 });
    }
    throw new Error(`Unexpected LIVE request API call: ${address}`);
  };

  try {
    let status = 200, payload;
    const response = {
      headersSent: false,
      setHeader() { return response; },
      status(code) { status = code; return response; },
      json(value) { payload = value; response.headersSent = true; return response; },
    };
    await liveRoom({
      method: 'POST',
      headers: { authorization: 'Bearer test-token', apikey: 'test-public-key' },
      query: {},
      body: { room, action: 'request' },
    }, response);
    assert.equal(status, 200);
    assert.deepEqual(payload, { state: 'pending', invited: false });
    assert.deepEqual(rpcCalls.at(-1), {
      address: 'https://vdyjrnkhdegvcgjzvvdk.supabase.co/rest/v1/rpc/mw_live_room_request',
      body: { p_room_name: room, p_name: 'Viewer', p_avatar: '' },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LIVE open admission allocates a stage seat without creating a pending request', async () => {
  const viewerId = '22222222-2222-4222-8222-222222222222';
  const hostId = '11111111-1111-4111-8111-111111111111';
  const room = 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const originalFetch = globalThis.fetch;
  const originalEnv = Object.fromEntries(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].map(key => [key, process.env[key]]));
  const rpcCalls = [];
  const livekitCalls = [];
  process.env.LIVEKIT_URL = 'http://livekit.test';
  process.env.LIVEKIT_API_KEY = 'test-key';
  process.env.LIVEKIT_API_SECRET = 'test-secret';
  globalThis.fetch = async (input, init = {}) => {
    const address = String(input);
    if (address.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: viewerId }), { status: 200 });
    if (address.includes('/rest/v1/mw_video_live_sessions?')) {
      return new Response(JSON.stringify([{ host_id: hostId, scope: 'public', is_live: true }]), { status: 200 });
    }
    if (address.includes('/rest/v1/mw_live_room_settings?')) {
      return new Response(JSON.stringify([{ settings: { admission: 'open', allowRequests: true, layout: 3 } }]), { status: 200 });
    }
    if (address.includes('/rest/v1/mw_live_room_members?')) return new Response('[]', { status: 200 });
    if (address.includes('/rest/v1/mw_profiles?')) {
      return new Response(JSON.stringify([{ display_name: 'Viewer', avatar_url: '' }]), { status: 200 });
    }
    if (address.includes('/twirp/livekit.RoomService/UpdateParticipant')) {
      livekitCalls.push({ address, body: JSON.parse(init.body || '{}') });
      return new Response('{}', { status: 200 });
    }
    if (address.includes('/rest/v1/rpc/')) {
      const body = JSON.parse(init.body || '{}');
      rpcCalls.push({ address, body });
      return new Response(JSON.stringify(address.endsWith('/mw_live_room_allocate_guest_seat') ? 'speaker' : []), { status: 200 });
    }
    throw new Error(`Unexpected open seating API call: ${address}`);
  };

  try {
    let status = 200, payload;
    const response = {
      headersSent: false,
      setHeader() { return response; },
      status(code) { status = code; return response; },
      json(value) { payload = value; response.headersSent = true; return response; },
    };
    await liveRoom({
      method: 'POST',
      headers: { authorization: 'Bearer open-seat-test-token', apikey: 'test-public-key' },
      query: {},
      body: { room, action: 'request' },
      headers: { authorization: `Bearer ${viewerId}`, apikey: 'test-public-key' },
    }, response);
    assert.equal(status, 200);
    assert.deepEqual(payload, { state: 'speaker', invited: false });
    assert.equal(livekitCalls.length, 1);
    assert.equal(livekitCalls[0].body.identity, viewerId);
    assert.ok(rpcCalls.some(call => call.address.endsWith('/mw_live_room_allocate_guest_seat')));
    assert.ok(!rpcCalls.some(call => call.address.endsWith('/mw_live_room_request')));
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('public Supabase content uses DOM text nodes and validates media URLs', () => {
  const homepage = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const publicMedia = readFileSync(new URL('../milkyway/public-media.js', import.meta.url), 'utf8');
  const publicArts = readFileSync(new URL('../milkyway/public-arts.js', import.meta.url), 'utf8');
  const artsChat = readFileSync(new URL('../milkyway/public-arts-chat.js', import.meta.url), 'utf8');
  const moderation = readFileSync(new URL('../milkyway/moderation.html', import.meta.url), 'utf8');
  assert.doesNotMatch(homepage, /innerHTML\s*=/);
  for (const source of [publicMedia, publicArts, artsChat]) {
    assert.doesNotMatch(source, /innerHTML\s*=|insertAdjacentHTML/);
    assert.match(source, /textContent/);
  }
  for (const source of [homepage, publicMedia, publicArts]) {
    assert.match(source, /https:/);
    assert.match(source, /safe\w*MediaUrl|safeMediaUrl/);
  }
  assert.doesNotMatch(moderation, /innerHTML\s*=/);
  assert.match(moderation, /textContent/);
});

test('registration prompts on protected actions without persistent guest feed buttons', () => {
  const auth = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  const shell = readFileSync(new URL('../milkyway/index.html', import.meta.url), 'utf8');
  const authCss = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const comments = readFileSync(new URL('../milkyway/app/ui/comments-sheet.js', import.meta.url), 'utf8');
  assert.match(auth, /auth\.signUp/);
  assert.match(auth, /emailRedirectTo/);
  assert.match(auth, /passwordMismatch/);
  assert.match(auth, /confirmEmailSent/);
  assert.match(auth, /auth-field-error/);
  assert.match(auth, /auth-close/);
  assert.match(auth, /this\.setMode\(mode === 'signup' \? 'signup' : 'signin'\)/);
  assert.doesNotMatch(shell, /data-auth-entry|class="auth-entry"/);
  assert.doesNotMatch(authCss, /\.auth-entry/);
  assert.match(main, /function showLive\(room = null\) \{\s*if \(!requireLogin\(\)\) return;/);
  assert.match(main, /function requireLogin\(force = false\) \{\s*if \(!force && auth\.signedIn\(\)\) return true;/);
  assert.match(main, /function showWalkie\(person = null\) \{\s*if \(!requireLogin\(\)\) return;/);
  assert.match(main, /else if \(nav === 'walkie'\) showWalkie\(\)/);
  assert.match(main, /nav === 'inbox'[\s\S]*?requireLogin\(\)/);
  assert.match(main, /else if \(nav === 'me'\) openProfile\(\)/);
  assert.match(feed, /#like\(post, on\) \{\s*if \(!this\.hooks\.requireLogin\(\)\) return;/);
  assert.match(comments, /if \(!body \|\| !this\.requireLogin\(\)\) return;/);
  const policy = readFileSync(new URL('../privacy.html', import.meta.url), 'utf8');
  const deletion = readFileSync(new URL('../account-deletion.html', import.meta.url), 'utf8');
  assert.match(policy, /account-deletion\.html/);
  assert.match(deletion, /mailto:masiyatunda@gmail\.com/);
  const appSettings = readFileSync(new URL('../milkyway/app/ui/settings-view.js', import.meta.url), 'utf8');
  assert.match(appSettings, /\/privacy\.html/);
  assert.match(appSettings, /\/account-deletion\.html/);
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const build = readFileSync(new URL('./build-cloudflare.mjs', import.meta.url), 'utf8');
  for (const page of ['privacy.html', 'account-deletion.html']) {
    assert.ok(server.includes(page), `${page} is served by server.js`);
    assert.ok(build.includes(page), `${page} is included in the static build`);
  }
});

test('signup normalizes email, detects obfuscated duplicates, and returns verification to the app', () => {
  const auth = readFileSync(new URL('../milkyway/app/ui/auth-sheet.js', import.meta.url), 'utf8');
  const network = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const errors = readFileSync(new URL('../milkyway/app/core/auth-errors.js', import.meta.url), 'utf8');
  const names = readFileSync(new URL('../milkyway/app/data/usernames.js', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const config = readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  const strings = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  assert.match(auth, /normalizeAuthEmail\(email\.value\)/);
  assert.match(auth, /data\.user && Array\.isArray\(data\.user\.identities\) && data\.user\.identities\.length === 0/);
  assert.match(auth, /emailRedirectTo: authCallbackRedirectTo\(\)/);
  assert.match(auth, /requestedDisplayName: displayName\.value/);
  assert.match(auth, /displayNameFromEmail\(normalizeAuthEmail\(email\.value\)\)/);
  assert.match(auth, /data\.user\?\.id && identity && data\.session/);
  assert.match(network, /export function authCallbackRedirectTo\(\)/);
  assert.match(network, /\?\s*NATIVE_OAUTH_CALLBACK\s*:\s*new URL\('\/milkyway\/', location\.origin\)\.href/);
  assert.match(config, /"com\.masiyatunda\.milkyway:\/\/auth\/callback"/);
  assert.match(errors, /export function isDuplicateEmailError/);
  assert.match(errors, /export function normalizeAuthEmail/);
  assert.match(names, /metadata\.full_name, metadata\.name, metadata\.given_name/);
  assert.match(main, /authMetadataDisplayName\(user\)/);
  for (const key of ['authEmailNotConfirmed', 'authVerificationExpired', 'authRateLimited', 'authNetworkError']) {
    assert.match(strings, new RegExp(`${key}:`));
  }
  assert.match(strings, /authEmailNotConfirmed: 'Thibitisha barua pepe/);
});

test('feed likes and saves require sign-in, send authenticated writes, and preserve failed-write reasons', () => {
  const feedData = readFileSync(new URL('../milkyway/app/data/feed.js', import.meta.url), 'utf8');
  const feedView = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const postViewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const network = readFileSync(new URL('../milkyway/app/core/net.js', import.meta.url), 'utf8');
  const api = readFileSync(new URL('../api/_lib/supa.js', import.meta.url), 'utf8');
  const saves = readFileSync(new URL('../api/_lib/saves.js', import.meta.url), 'utf8');
  const saveMigration = readFileSync(new URL('../supabase/migrations/20261115_milkyway_saves_rls.sql', import.meta.url), 'utf8');
  assert.match(feedView, /if \(act === 'save'\) \{ if \(this\.hooks\.requireLogin\(\)\)/);
  assert.match(feedView, /#like\(post, on\) \{\s*if \(!this\.hooks\.requireLogin\(\)\) return;/);
  assert.match(feedView, /if \(error\?\.status === 401 \|\| !auth\.signedIn\(\)\) \{ this\.hooks\.requireLogin\(true\); return; \}/);
  assert.match(postViewer, /if \(!post \|\| !this\.hooks\.requireLogin\?\.\(\)\) return;/);
  assert.match(postViewer, /if \(error\?\.status === 401 \|\| !auth\.signedIn\(\)\) \{ this\.hooks\.requireLogin\?\.\(true\); return; \}/);
  assert.match(feedData, /if \(!auth\.userId\) return Promise\.reject\(friendly\(\{ status: 401 \}/);
  assert.match(feedData, /rest\('mw_signals\?on_conflict=post_id,user_id,kind'.*body: \{ post_id: op\.post, user_id: op\.user, kind: 'light' \}/);
  assert.match(feedData, /api\(`\$\{config\.api\.feed\}\?action=save`, \{ method: 'POST', body: \{ post: op\.post, on: op\.on \}/);
  assert.match(feedData, /throw writeError\(error\)/);
  assert.match(feedData, /const writeError = error => error\?\.status === 401 \? friendly\(error, 'likeFailed'\) : error/);
  assert.match(feedData, /current\.liked === on \? previous : \{\}/);
  assert.match(feedData, /current\.saved === on \? \{ saved: wasSaved \} : \{\}/);
  assert.match(network, /if \(token\) init\.headers\.Authorization = `Bearer \$\{token\}`/);
  assert.match(network, /data\?\.details, data\?\.hint/);
  assert.match(api, /data\.details, data\.hint/);
  assert.match(api, /throw new ApiError\(status, message \|\| 'Request failed\.'/);
  assert.match(saves, /mw_saves\?on_conflict=post_id,user_id/);
  assert.match(saveMigration, /create unique index if not exists mw_saves_post_user_key on public\.mw_saves \(post_id, user_id\)/);
  assert.match(saves, /String\(error\?\.message \|\| 'Saved posts are unavailable right now\.'/);
});

test('Orbit post downloads report progress and use browser or native persistent-save flows', () => {
  const feedView = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const downloader = readFileSync(new URL('../milkyway/app/core/post-download.js', import.meta.url), 'utf8');
  const styles = readFileSync(new URL('../milkyway/app/app.css', import.meta.url), 'utf8');
  const translations = readFileSync(new URL('../milkyway/app/core/i18n.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  assert.match(feedView, /const download = rail\('download', downloadIcon, t\('downloadPost'\)\)/);
  assert.match(feedView, /download\.dataset\.noSwipe = 'true'/);
  assert.match(feedView, /r\.download\.hidden = Boolean\(post\.kind\) \|\| type === 'text'/);
  assert.match(feedView, /downloadPostMedia\(\{/);
  assert.match(feedView, /onProgress: progress =>/);
  assert.match(downloader, /response\.headers\.get\('content-length'\)/);
  assert.match(downloader, /response\.body\.getReader\(\)/);
  assert.match(downloader, /context\.drawImage\(logo/);
  assert.match(downloader, /canvas\.toBlob/);
  assert.match(downloader, /canvas\.captureStream\(30\)/);
  assert.match(downloader, /new Recorder\(stream/);
  assert.match(downloader, /VIDEO_WATERMARK_MAX_SECONDS = 180/);
  assert.match(downloader, /triggerDirectDownload\(address\.href/);
  assert.match(downloader, /searchParams\.set\('download', filename\)/);
  assert.match(downloader, /enqueueMediaDownload/);
  assert.match(downloader, /getMediaDownloadStatus/);
  assert.match(downloader, /if \(error\?\.mediaHttpStatus\) throw error/);
  assert.match(feedView, /DOWNLOAD_PERMISSION_DENIED/);
  assert.match(downloader, /output \|\|= source/);
  assert.match(styles, /\.rail-btn\.rail-download\.downloading/);
  assert.match(translations, /downloadWatermarked:/);
  assert.match(translations, /downloadOriginalFallback:/);
  assert.match(translations, /downloadAndroidSaved:/);
  assert.match(translations, /downloadStarted:/);
  assert.match(translations, /downloadPermissionDenied:/);
  assert.match(worker, /app\/core\/post-download\.js/);
});

test('LIVE token keeps viewers subscribed until the server records host approval', async () => {
  const hostId = '11111111-1111-4111-8111-111111111111';
  const viewerId = '22222222-2222-4222-8222-222222222222';
  const room = 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const originalFetch = globalThis.fetch;
  const previousEnv = Object.fromEntries(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].map(key => [key, process.env[key]]));
  let memberState = 'pending';
  process.env.LIVEKIT_URL = 'wss://live.example.test';
  process.env.LIVEKIT_API_KEY = 'test-key';
  process.env.LIVEKIT_API_SECRET = 'test-secret';
  globalThis.fetch = async input => {
    const address = String(input);
    if (address.includes('/twirp/livekit.RoomService/ListRooms')) return new Response('{"rooms":[]}', { status: 200 });
    if (address.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: viewerId }), { status: 200 });
    if (address.includes('/mw_video_live_sessions?')) return new Response(JSON.stringify([{ host_id: hostId, scope: 'public', is_live: true }]), { status: 200 });
    if (address.includes('/mw_live_room_settings?')) return new Response(JSON.stringify([{ settings: {} }]), { status: 200 });
    if (address.includes('/mw_live_room_members?')) return new Response(JSON.stringify([{ state: memberState, host_muted: false }]), { status: 200 });
    if (address.includes('/mw_profiles?')) return new Response(JSON.stringify([]), { status: 200 });
    throw new Error(`Unexpected LIVE token request: ${address}`);
  };
  const call = async body => {
    let status = 200, payload;
    const response = { setHeader() { return response; }, status(code) { status = code; return response; }, json(value) { payload = value; return response; } };
    await livekitToken({ method: 'POST', headers: { authorization: 'Bearer test-user-token', apikey: 'test-public-key' }, body: { room, identity: viewerId, role: 'viewer', ...body } }, response);
    assert.equal(status, 200);
    return JSON.parse(Buffer.from(payload.token.split('.')[1], 'base64url').toString('utf8')).video;
  };

  try {
    assert.equal((await call({ stage: true })).canPublish, false, 'a viewer cannot self-promote by requesting a stage token');
    memberState = 'speaker';
    assert.equal((await call({ stage: true })).canPublish, true, 'the server grants publishing only after the member is approved');
    assert.equal((await call({})).canPublish, true, 'an approved guest receives publishing rights even without a client stage flag');
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('service worker precaches every core module', () => {
  const sw = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  for (const folder of ['core', 'data', 'ui']) {
    for (const file of readdirSync(new URL(`../milkyway/app/${folder}/`, import.meta.url))) {
      assert.ok(sw.includes(`./app/${folder}/${file}`), `${folder}/${file} is precached`);
    }
  }
  assert.ok(sw.includes('./app/core/update-check.js'));
  assert.doesNotMatch(sw, /VIDEO_STORAGE/, 'video fetch handler uses the current storage URL matcher');
});

test('app checks deployment version without caching and offers refresh for stale clients', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ buildId: 'deploy-new' });
  };
  assert.equal(await checkDeployment('deploy-old', fetchImpl), 'deploy-new');
  assert.equal(await checkDeployment('deploy-new', fetchImpl), null);
  assert.equal(requests[0].init.cache, 'no-store');
  assert.match(requests[0].url, /\/milkyway\/app\/app-version\.json$/);

  const updater = readFileSync(new URL('../milkyway/app/core/update-check.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  const cache = readFileSync(new URL('../sw-cache.js', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../tools/build-cloudflare.mjs', import.meta.url), 'utf8');
  assert.match(updater, /registration\.update\(\)/);
  assert.match(updater, /controllerchange/);
  assert.match(updater, /mw-update-notice/);
  assert.match(worker, /update-check\.js/);
  assert.match(cache, /\['no-store', 'reload', 'no-cache'\]/);
  assert.match(cache, /async function freshAsset\(event, name\)/);
  assert.match(cache, /request\.destination === 'script' \|\| request\.destination === 'style'/);
  assert.match(cache, /fetch\(request, \{ cache: 'reload' \}\)/);
  assert.match(cache, /if \(saved\)\s*\{\s*keep\(event, refresh\.catch\(\(\) => \{\}\)\);\s*return saved;/);
  assert.match(build, /CF_PAGES_COMMIT_SHA/);
  assert.match(build, /app-version\.json/);
  assert.match(build, /versionedWorker/);
});

test('media uploads stay optimized while Orbit media bypasses stale offline caches', () => {
  const optimizer = readFileSync(new URL('../milkyway/app/core/media-optimizer.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../milkyway/app/core/media-worker.js', import.meta.url), 'utf8');
  const imageOptimizer = readFileSync(new URL('../milkyway/app/core/media-image.js', import.meta.url), 'utf8');
  const compose = readFileSync(new URL('../milkyway/app/ui/compose-sheet.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const viewer = readFileSync(new URL('../milkyway/app/ui/post-viewer.js', import.meta.url), 'utf8');
  const media = readFileSync(new URL('../milkyway/app/core/media.js', import.meta.url), 'utf8');
  const cache = readFileSync(new URL('../sw-cache.js', import.meta.url), 'utf8');
  const serviceWorker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  const updater = readFileSync(new URL('../milkyway/app/core/update-check.js', import.meta.url), 'utf8');
  assert.match(optimizer, /new Worker\(new URL\('\.\/media-worker\.js'/);
  assert.match(optimizer, /export async function optimizeVideo/);
  assert.match(optimizer, /videoBitsPerSecond:\s*1_500_000/);
  assert.match(worker, /optimizeImageFile\(file\)/);
  assert.match(imageOptimizer, /new OffscreenCanvas/);
  assert.match(compose, /optimizeVideo\(selectedVideo/);
  assert.match(compose, /mapConcurrent\(this\.files,\s*2/);
  assert.match(feed, /r\.img\.loading = index === this\.pager\.index \? 'eager' : 'lazy'/);
  assert.match(viewer, /photoPreviewItems\(post\)\[index\]/);
  assert.match(viewer, /device\.saveData \? 0 : device\.slowNetwork \? 1 : 2/);
  assert.match(serviceWorker, /directMedia:\s*true/);
  assert.match(serviceWorker, /milkyway-images.*mw-media-v1.*mw-feed-videos.*mw-offline-videos/);
  assert.match(cache, /options\.directMedia && !shellImage/);
  assert.doesNotMatch(serviceWorker, /savedVideo|VIDEO_CACHES|mw-reconnect/);
  assert.doesNotMatch(media, /mw_cdn_off|disableCdn|sessionStorage/);
  assert.match(media, /return typeof url === 'string' \? url : ''/);
  assert.match(cache, /response\.ok \|\| response\.type === 'opaque'/);
  assert.match(cache, /cache\.put\(request, response\.clone\(\)\)/);
  assert.doesNotMatch(cache, /IMAGE_LIMIT|IMAGE_MAX_BYTES/);
  assert.match(cache, /address\.pathname\.startsWith\('\/storage\/v1\/object\/public\/portfolio\/'\)/);
  assert.match(updater, /navigator\.storage\?\.persist/);
});

test('provider keys are configured in one place', () => {
  const source = readFileSync(new URL('../milkyway/app/config.js', import.meta.url), 'utf8');
  for (const key of ['supabase', 'livekit', 'MW_CONFIG']) assert.ok(source.includes(key));
  assert.doesNotMatch(source, /cloudinary|imageCdn/i);
  assert.match(source, /import\.meta\.env\?\.VITE_SUPABASE_URL/);
  assert.match(source, /import\.meta\.env\?\.VITE_SUPABASE_ANON_KEY/);
  assert.match(source, /Supabase anon key is missing/);
  assert.match(source, /resolved\.livekit\.directTokenEndpoint/);
  for (const folder of ['core', 'data', 'ui']) {
    for (const file of readdirSync(new URL(`../milkyway/app/${folder}/`, import.meta.url))) {
      const code = readFileSync(new URL(`../milkyway/app/${folder}/${file}`, import.meta.url), 'utf8');
      assert.doesNotMatch(code, /sb_publishable_|supabase\.co/, `${folder}/${file} reads keys from config.js`);
    }
  }
});

test('Supabase URL environment is used by browser builds and server handlers', () => {
  const appConfig = readFileSync(new URL('../milkyway/app/config.js', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../tools/build-cloudflare.mjs', import.meta.url), 'utf8');
  const adapter = readFileSync(new URL('../api/_lib/supa.js', import.meta.url), 'utf8');
  const edge = readFileSync(new URL('../supabase/functions/_shared/milkyway-token.ts', import.meta.url), 'utf8');
  const serviceWorker = readFileSync(new URL('../milkyway/sw.js', import.meta.url), 'utf8');
  const moderation = readFileSync(new URL('../milkyway/moderation.html', import.meta.url), 'utf8');
  assert.match(build, /process\.env\.VITE_SUPABASE_URL/);
  assert.match(build, /process\.env\.VITE_SUPABASE_ANON_KEY/);
  assert.match(build, /process\.env\.SUPABASE_URL/);
  assert.match(build, /without quotes or brackets/);
  assert.match(build, /window\.MW_CONFIG/);
  assert.match(build, /anonKey:\$\{anonKey\}/);
  assert.match(adapter, /'VITE_SUPABASE_URL'/);
  assert.match(edge, /Deno\.env\.get\('VITE_SUPABASE_URL'\)/);
  assert.match(appConfig, /normalizeSupabaseUrl/);
  assert.match(serviceWorker, /isPublicStorageUrl/);
  assert.doesNotMatch(serviceWorker, /https:\/\/[^"']+\.supabase\.co/);
  assert.match(moderation, /createClient\(config\.supabase\.url,config\.supabase\.anonKey\)/);
  assert.doesNotMatch(moderation, /https:\/\/[^"']+\.supabase\.co/);
});

test('Cloudflare build accepts configured Supabase origin and rejects malformed URL before cleaning dist', () => {
  const buildPath = new URL('../tools/build-cloudflare.mjs', import.meta.url);
  const source = readFileSync(buildPath, 'utf8');
  assert.ok(source.indexOf('configuredSupabaseUrl') < source.indexOf('rmSync(out'));
  assert.match(source, /process\.env\.VITE_SUPABASE_URL\?\.trim\(\) \|\| process\.env\.SUPABASE_URL/);
  assert.match(source, /new URL\(configuredSupabaseUrl\)/);
  assert.match(source, /plain HTTPS origin without quotes or brackets/);
});

test('Cloudflare Pages routes production hosts to the primary custom domain', async () => {
  const wrangler = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const apiMiddleware = readFileSync(new URL('../functions/api/_middleware.js', import.meta.url), 'utf8');
  const fetchAdapter = readFileSync(new URL('../api/_lib/fetch-adapter.js', import.meta.url), 'utf8');
  const supa = readFileSync(new URL('../api/_lib/supa.js', import.meta.url), 'utf8');
  const supabase = readFileSync(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  const capacitor = JSON.parse(readFileSync(new URL('../capacitor.config.json', import.meta.url), 'utf8'));
  const androidCapacitor = JSON.parse(readFileSync(new URL('../android/capacitor/app/src/main/assets/capacitor.config.json', import.meta.url), 'utf8'));
  const appConfig = readFileSync(new URL('../milkyway/app/config.js', import.meta.url), 'utf8');
  const tokenFunction = readFileSync(new URL('../supabase/functions/_shared/milkyway-token.ts', import.meta.url), 'utf8');
  const homepage = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const middleware = await import('../functions/_middleware.js');
  assert.match(wrangler, /^name = "milkyway-project"$/m);
  assert.match(wrangler, /^LIVEKIT_URL = "wss:\/\/masiyatunda-milkyway-live-mgh6b1np\.livekit\.cloud"$/m);
  assert.match(apiMiddleware, /onRequest = \(\{ request, env \}\)/);
  assert.match(apiMiddleware, /runApi\(name, request, env\)/);
  assert.match(fetchAdapter, /runApi\(name, request, environment = null\)/);
  assert.match(fetchAdapter, /env: environment/);
  assert.match(supa, /makeContext\(user, token, key, request\.env\)/);
  assert.match(supabase, /site_url = "https:\/\/www\.masiyatunda\.com"/);
  assert.match(supabase, /"https:\/\/milkyway-project\.pages\.dev\/\*\*"/);
  assert.match(supabase, /"https:\/\/masiyatunda\.workers\.dev\/\*\*"/);
  assert.equal(capacitor.server.url, 'https://www.masiyatunda.com/milkyway/');
  assert.deepEqual(androidCapacitor.server.allowNavigation, capacitor.server.allowNavigation);
  for (const host of ['milkyway-project.pages.dev', 'masiyatunda.workers.dev']) {
    assert.ok(capacitor.server.allowNavigation.includes(host));
    assert.ok(supabase.includes(`"https://${host}/**"`));
  }
  assert.doesNotMatch(JSON.stringify(capacitor), /onrender\.com/);
  assert.match(tokenFunction, /origin === 'https:\/\/masiyatunda\.workers\.dev'/);
  assert.doesNotMatch(tokenFunction, /onrender\.com/);
  assert.match(appConfig, /Supabase anon key is missing/);
  assert.match(appConfig, /VITE_SUPABASE_ANON_KEY/);
  assert.match(homepage, /rel="canonical" href="https:\/\/www\.masiyatunda\.com\/"/);

  for (const host of ['masiyatunda.com', 'milkyway-project.pages.dev']) {
    const response = await middleware.onRequest({
      request: new Request(`https://${host}/milkyway/?from=old-host`),
      next: () => { throw new Error('non-canonical host must redirect'); },
    });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), 'https://www.masiyatunda.com/milkyway/?from=old-host');
  }
  const response = await middleware.onRequest({
    request: new Request('https://www.masiyatunda.com/api/milkyway-health'),
    next: () => new Response('ok'),
  });
  assert.equal(await response.text(), 'ok');
});

test('Cloudflare API rejects oversized JSON bodies before parsing', async () => {
  const body = JSON.stringify({ value: 'x'.repeat(16 * 1024) });
  const response = await runApi('milkyway-health', new Request('https://www.masiyatunda.com/api/milkyway-health', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  }));
  assert.equal(response.status, 413);
  assert.match(response.headers.get('x-request-id') || '', /^[a-z0-9-]{36}$/i);
});

test('LiveKit cleanup worker consumes the database RPC lease shape and completes the job', async () => {
  const originalFetch = globalThis.fetch;
  const previousEnv = Object.fromEntries(['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'].map(key => [key, process.env[key]]));
  const room = 'mw-video-live-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const leaseId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const calls = [];
  process.env.LIVEKIT_URL = 'wss://live.example.test';
  process.env.LIVEKIT_API_KEY = 'test-key';
  process.env.LIVEKIT_API_SECRET = 'test-secret';
  globalThis.fetch = async address => {
    calls.push(String(address));
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const ctx = {
    async rpc(name, args) {
      calls.push(`${name}:${JSON.stringify(args)}`);
      if (name === 'mw_room_cleanup_claim') return [{ job_room_name: room, job_lease_id: leaseId }];
      return true;
    },
  };
  try {
    assert.equal(await closeRoom(ctx, room), true);
    assert.ok(calls.some(call => call === `mw_room_cleanup_complete:${JSON.stringify({ p_room_name: room, p_lease_id: leaseId })}`));
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('expired ringing calls are ended and cannot obtain a LiveKit token', async () => {
  const originalFetch = globalThis.fetch;
  const previousEnv = Object.fromEntries(['SUPABASE_URL', 'SUPABASE_ANON_KEY'].map(key => [key, process.env[key]]));
  const userId = '11111111-1111-4111-8111-111111111111';
  const callId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const call = {
    id: callId, caller_id: userId, callee_id: '22222222-2222-4222-8222-222222222222',
    status: 'ringing', offer: { mode: 'video' }, created_at: new Date(Date.now() - 120000).toISOString(),
  };
  const calls = [];
  process.env.SUPABASE_URL = 'https://unit.supabase.test';
  process.env.SUPABASE_ANON_KEY = 'test-key';
  globalThis.fetch = async (address, init = {}) => {
    const url = String(address);
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/auth/v1/user')) return new Response(JSON.stringify({ id: userId }), { status: 200 });
    if (url.includes('/rpc/mw_room_cleanup_claim')) return new Response('[]', { status: 200 });
    if (url.includes('/rpc/mw_room_cleanup_enqueue')) return new Response('null', { status: 200 });
    if (url.includes('/rest/v1/mw_dm_calls?') && init.method === 'PATCH') return new Response('[]', { status: 200 });
    if (url.includes('/rest/v1/mw_dm_calls?')) return new Response(JSON.stringify([call]), { status: 200 });
    throw new Error(`Unexpected call-token request: ${url}`);
  };
  let status = 200, payload;
  const response = {
    headersSent: false,
    setHeader() { return response; },
    status(code) { status = code; return response; },
    json(value) { payload = value; response.headersSent = true; return response; },
  };
  try {
    await callApi({
      method: 'POST', headers: { authorization: 'Bearer test-token', apikey: 'test-key', 'x-request-id': 'test-request-id' },
      query: { action: 'token' }, body: { id: callId },
    }, response);
    assert.equal(status, 409);
    assert.match(payload.error, /call has ended/i);
    const update = calls.find(item => item.method === 'PATCH' && item.url.includes('/rest/v1/mw_dm_calls?'));
    assert.deepEqual(update.body.answer, { outcome: 'missed' });
    assert.ok(calls.every(item => !item.url.includes('twirp/livekit.RoomService')));
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('production hardening scopes cleanup leases and uses short locale-aware lifecycle formatting', () => {
  const migration = readFileSync(new URL('../supabase/migrations/20261126_milkyway_production_hardening.sql', import.meta.url), 'utf8');
  const liveToken = readFileSync(new URL('../api/milkyway-livekit-token.js', import.meta.url), 'utf8');
  const edgeToken = readFileSync(new URL('../supabase/functions/_shared/milkyway-token.ts', import.meta.url), 'utf8');
  const dom = readFileSync(new URL('../milkyway/app/ui/dom.js', import.meta.url), 'utf8');
  const liveSession = readFileSync(new URL('../milkyway/app/ui/live-session.js', import.meta.url), 'utf8');
  assert.match(migration, /requested_by uuid not null references auth\.users/);
  assert.match(migration, /where q\.requested_by = auth\.uid\(\)/);
  assert.match(migration, /mw_live_room_send_like/);
  assert.match(migration, /mw_live_room_like_status/);
  assert.match(liveToken, /ttlSeconds:\s*60/);
  assert.doesNotMatch(edgeToken, /ttl:\s*'1h'|'10m'/);
  assert.match(edgeToken, /milkyway-project\.pages\.dev/);
  assert.match(dom, /Intl\.DateTimeFormat/);
  assert.match(dom, /Intl\.NumberFormat/);
  assert.match(dom, /Intl\.RelativeTimeFormat/);
  assert.match(liveSession, /'like-status'/);
  assert.match(liveSession, /status\.isLive === false/);
});

test('public posts use the published schema without owner or publication filtering', async () => {
  const rows = [
    { id: 'draft', created_at: '2026-01-02T00:00:00Z', title: 'Draft', category: 'art', description: 'First', media_url: '', media_type: 'image', title_en: 'Draft EN', title_sw: '', description_en: '', description_sw: '', storage_path: 'uploads/draft.jpg', published: false, extra_info: null },
    { id: 'legacy', created_at: '2026-01-01T00:00:00Z', title: '', category: '', description: '', media_url: 'https://cdn.example.test/legacy.png', media_type: 'image', title_en: '', title_sw: 'Legacy', description_en: '', description_sw: '', storage_path: '', published: null, extra_info: { source: 'test' } },
    ...Array.from({ length: 15 }, (_, index) => ({
      id: `post-${index + 3}`,
      created_at: `2025-12-${String(31 - index).padStart(2, '0')}T00:00:00Z`,
      title: `Post ${index + 3}`,
      category: 'art',
      description: '',
      media_url: `https://cdn.example.test/${index + 3}.jpg`,
      media_type: 'image',
      title_en: '',
      title_sw: '',
      description_en: '',
      description_sw: '',
      storage_path: '',
      published: true,
      extra_info: null,
    })),
  ];
  let selected = '';
  let queriedTable = '';
  let storagePath = '';
  const sb = {
    from(table) {
      queriedTable = table;
      return {
        select(columns) { selected = columns; return this; },
        order(column, options) { assert.equal(column, 'created_at'); assert.deepEqual(options, { ascending: false }); return this; },
        range(from, to) { assert.equal(from, 0); assert.equal(to, 499); return Promise.resolve({ data: rows, error: null }); },
      };
    },
    storage: {
      from(bucket) {
        assert.equal(bucket, 'portfolio');
        return { getPublicUrl(path) { storagePath = path; return { data: { publicUrl: `https://storage.example.test/${path}` } }; } };
      },
    },
  };
  const posts = await loadPublicPosts(sb);
  assert.equal(posts.length, 17);
  assert.equal(queriedTable, 'posts');
  assert.equal(selected, 'id,created_at,title,category,description,media_url,media_type,title_en,title_sw,description_en,description_sw,storage_path,published,extra_info');
  assert.deepEqual(posts.slice(0, 2).map(post => post.published), [false, null]);
  assert.equal(storagePath, 'uploads/draft.jpg');
  assert.equal(posts[0].media_url, 'https://storage.example.test/uploads/draft.jpg');
  assert.equal(posts[0].caption, 'Draft EN\nFirst');
  assert.equal(posts[1].caption, 'Legacy');
  assert.ok(posts.every(post => post.public_post && post.author_id === ''));
  assert.ok(posts.every(post => post.audience === 'everyone'));
});

test('public post media URLs normalize signed portfolio objects before use', () => {
  const paths = [];
  const sb = { storage: { from(bucket) {
    assert.equal(bucket, 'portfolio');
    return { getPublicUrl(path) { paths.push(path); return { data: { publicUrl: `https://storage.example.test/${encodeURI(path)}` } }; } };
  } } };
  assert.equal(portfolioMediaUrl(sb, {
    media_url: 'https://storage.example.test/storage/v1/object/sign/portfolio/milkyway/photo%20one.jpg?token=expired',
  }), 'https://storage.example.test/milkyway/photo%20one.jpg');
  assert.deepEqual(paths, ['milkyway/photo one.jpg']);
});

test('public profile post loader fetches every page', async () => {
  const rows = Array.from({ length: 501 }, (_, index) => ({
    id: `page-${index}`,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    title: `Post ${index}`,
    category: 'art',
    description: '',
    media_url: `https://cdn.example.test/${index}.jpg`,
    media_type: 'image',
    title_en: '',
    title_sw: '',
    description_en: '',
    description_sw: '',
    storage_path: '',
    published: false,
    extra_info: null,
  }));
  const offsets = [];
  const sb = {
    from() {
      return {
        select() { return this; },
        order() { return this; },
        range(from, to) {
          offsets.push([from, to]);
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
        },
      };
    },
  };
  const posts = await loadPublicPosts(sb);
  assert.equal(posts.length, 501);
  assert.deepEqual(offsets, [[0, 499], [500, 999]]);
});

test('public posts retry missing optional columns and retain direct media URLs', async () => {
  const missingColumns = ['created_at', 'title', 'title_sw', 'extra_info'];
  const selections = [];
  const orders = [];
  let selected = '';
  const sb = {
    from(table) {
      assert.equal(table, 'posts');
      return {
        select(columns) { selected = columns; selections.push(columns); return this; },
        order(column, options) { orders.push(column); assert.deepEqual(options, { ascending: false }); return this; },
        range() {
          const missing = missingColumns.find(column => selected.split(',').includes(column));
          if (missing) return Promise.resolve({ data: null, error: { message: `column posts.${missing} does not exist` } });
          return Promise.resolve({
            data: [{ id: 'nullable', title: null, category: null, description: null, media_url: 'https://cdn.example.test/photo.jpg', media_type: null, storage_path: null, published: null }],
            error: null,
          });
        },
      };
    },
  };

  const posts = await loadPublicPosts(sb);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].media_url, 'https://cdn.example.test/photo.jpg');
  assert.equal(posts[0].media_type, 'image');
  assert.equal(posts[0].caption, '');
  assert.equal(posts[0].published, null);
  assert.equal(selections.length, missingColumns.length + 1);
  assert.equal(selections.at(-1).includes('created_at'), false);
  assert.equal(selections.at(-1).includes('title_sw'), false);
  assert.equal(selections.at(-1).includes('extra_info'), false);
  assert.deepEqual(orders.slice(0, 2), ['created_at', 'id']);
});

test('public posts reject malformed Supabase responses instead of treating them as empty', async () => {
  const sb = {
    from() {
      return {
        select() { return this; },
        order() { return this; },
        range() { return Promise.resolve({ data: null, error: null }); },
      };
    },
  };
  await assert.rejects(loadPublicPosts(sb), /invalid public posts response/);
});

test('profile public posts query all authors with published status enabled', async () => {
  let selected = '';
  let filter = null;
  const sb = {
    from(table) {
      assert.equal(table, 'posts');
      return {
        select(columns) { selected = columns; return this; },
        eq(column, value) { filter = [column, value]; return this; },
        order(column) { assert.equal(column, 'created_at'); return this; },
        range() {
          return Promise.resolve({
            data: [
              { id: 'published', published: true, author_id: A, author_username: 'alice', media_url: 'https://cdn.example.test/published.jpg' },
              { id: 'draft', published: false, media_url: 'https://cdn.example.test/draft.jpg' },
            ].filter(post => post.published === filter?.[1]),
            error: null,
          });
        },
      };
    },
  };
  const posts = await loadPublicPosts(sb, { publishedOnly: true });
  assert.deepEqual(filter, ['published', true]);
  assert.equal(selected.split(',').includes('published'), true);
  assert.equal(selected.split(',').includes('author_id'), true);
  assert.deepEqual(posts.map(post => post.public_post_id), ['published']);
  assert.equal(posts[0].profile_owner_id, A);
  assert.equal(publicPostMatchesProfile(posts[0], { id: A }), true);
  assert.equal(publicPostMatchesProfile(posts[0], { id: B, username: 'alice' }), true);
  assert.equal(publicPostMatchesProfile({ public_post: true }, { id: A }), false);
  assert.equal(publicPostMatchesProfile({ owner_id: B }, { id: A, username: 'alice' }), false);
  assert.equal(publicPostMatchesProfile({ handle: '@alice' }, { id: A, username: 'alice' }), true);
});

test('Nova profile merges public Orbit posts into the grid and counter data', () => {
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const publicPosts = readFileSync(new URL('../milkyway/app/data/public-posts.js', import.meta.url), 'utf8');
  const connections = readFileSync(new URL('../milkyway/app/ui/followers-view.js', import.meta.url), 'utf8');

  assert.doesNotMatch(profile, /public_post === true && String\(id\) === String\(auth\.userId/);
  assert.match(profile, /profileOwnsPost\(post, id, username\)/);
  assert.match(profile, /owner_id/);
  assert.match(profile, /results\.push\(\.\.\.await loadPublicPosts\(sb, \{ publishedOnly: true \}\)\)/);
  assert.match(profile, /this\.tabs\?\.querySelectorAll\('\[data-profile-tab\]'\)\.forEach/);
  assert.match(profile, /tabs\.addEventListener\('click'/);
  assert.match(profile, /role: 'tabpanel'/);
  assert.match(profile, /grid\.dataset\.profilePanel = tab/);
  assert.match(profile, /loadProfilePosts\(sb, id, resolvedUsername\),/);
  assert.doesNotMatch(profile, /quiet\(loadProfilePosts\(sb, id, username\)\)/);
  assert.match(profile, /cachedProfilePosts\(id, username\)/);
  assert.match(profile, /this\.posts = Array\.isArray\(posts\) \? posts\.filter/);
  assert.match(profile, /count\(this\.posts\.filter\(isPostsTabPost\)\.length\)/);
  assert.match(profile, /const isPostsTabPost = post => isPublicProfilePost\(post\) \|\| !post\?\.audience \|\| post\.audience === 'everyone'/);
  assert.match(profile, /this\.posts\.filter\(tab === 'private' \? isPrivateProfilePost : isPostsTabPost\)/);
  assert.match(profile, /const profileHeader = h\('section', \{ class: 'profile-header'/);
  assert.match(profile, /profileHeader, tabs, grid/);
  assert.match(profile, /\.range\(offset, offset \+ PROFILE_POST_PAGE_SIZE - 1\)/);
  assert.doesNotMatch(profile, /sort\(\(a, b\) => Date\.parse\(b\.created_at \|\| ''\) - Date\.parse\(a\.created_at \|\| ''\)\)\.slice\(0, 100\)/);
  assert.match(profile, /audience: row\.public_post \? 'everyone' : row\.audience/);
  assert.match(profile, /\^\(\?:null\|undefined\)\$/i);
  assert.match(profile, /function setProfileTileImage\(img, url, onFail\)/);
  assert.match(profile, /img\.src = url;/);
  assert.doesNotMatch(profile, /setImage\(img|poster\(url/);
  assert.match(profile, /post\.public_post \? url/);
  assert.match(publicPosts, /select\(columns\)/);
  assert.match(publicPosts, /'id', 'created_at', 'title', 'category', 'description', 'media_url', 'media_type'/);
  assert.doesNotMatch(publicPosts, /\.eq\(['"](?:user_id|author_id)['"]/);
  assert.match(publicPosts, /query = query\.eq\('published', true\)/);
  assert.match(publicPosts, /PUBLIC_POST_OPTIONAL_COLUMNS/);
  assert.match(publicPosts, /'user_id', 'author_id', 'owner_id', 'username', 'handle', 'author_username', 'author_handle'/);
  assert.match(publicPosts, /profile_owner_id: row\.author_id \|\| row\.user_id \|\| row\.owner_id/);
  assert.match(profile, /name: profileText\(profile\.name\)/);
  assert.match(profile, /bio: profileText\(profile\.bio\)/);
  assert.match(connections, /for \(const id of ids\) \{\s*if \(peopleById\.has\(id\)\) continue;/);
  assert.match(connections, /name: 'MilkyWay',\s*username: '',\s*avatar: '',\s*private: null/);
  assert.match(connections, /showing available follower entries/);
});

test('online presence never substitutes for an active LIVE session', () => {
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const profile = readFileSync(new URL('../milkyway/app/ui/profile-view.js', import.meta.url), 'utf8');
  const connections = readFileSync(new URL('../milkyway/app/ui/followers-view.js', import.meta.url), 'utf8');
  const liveData = readFileSync(new URL('../milkyway/app/data/live.js', import.meta.url), 'utf8');
  const inbox = readFileSync(new URL('../milkyway/app/ui/inbox-view.js', import.meta.url), 'utf8');

  assert.match(main, /profileView\(\)\.then\(view => view\.open\(profile, options\)\)\.catch/);
  assert.doesNotMatch(profile, /presence\.visible/);
  assert.match(profile, /profile-online-status/);
  assert.match(profile, /presence\?\.isOnline === 'function'/);
  assert.match(connections, /presence\?\.isOnline === 'function'/);
  assert.match(connections, /select\('host_id,room_name,is_live'\)\.eq\('is_live', true\)/);
  assert.match(connections, /withLiveStatusFallback/);
  assert.match(connections, /\.filter\(isLiveSession\)/);
  assert.match(liveData, /row\?\.is_live[\s\S]*row\?\.status[\s\S]*=== 'live'/);
  assert.match(connections, /this\.liveRooms\?\.get\?\.\(id\)/);
  assert.doesNotMatch(connections, /new Map\(saved\.liveRooms/);
  assert.match(connections, /liveRoom \? h\('span', \{ class: 'connection-live-badge' \}, 'LIVE'\)/);
  assert.match(inbox, /presence\.isOnline\(this\.peer\.id\) \? t\('online'\)/);
});

test('live session reads and writes tolerate missing columns and status-based schemas', () => {
  const liveData = readFileSync(new URL('../milkyway/app/data/live.js', import.meta.url), 'utf8');
  const studio = readFileSync(new URL('../milkyway/app/ui/studio-view.js', import.meta.url), 'utf8');
  const roomApi = readFileSync(new URL('../api/milkyway-live-room.js', import.meta.url), 'utf8');
  const tokenApi = readFileSync(new URL('../api/milkyway-livekit-token.js', import.meta.url), 'utf8');
  const accountApi = readFileSync(new URL('../api/milkyway-account.js', import.meta.url), 'utf8');
  const edge = readFileSync(new URL('../supabase/functions/_shared/milkyway-token.ts', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../supabase/migrations/20261104_milkyway_live_session_schema_compat.sql', import.meta.url), 'utf8');
  const generator = readFileSync(new URL('../tools/build-supabase-repair.mjs', import.meta.url), 'utf8');
  const repair = readFileSync(new URL('../supabase/milkyway-schema-repair.sql', import.meta.url), 'utf8');
  const bootstrap = readFileSync(new URL('../supabase/milkyway-new-project-bootstrap.sql', import.meta.url), 'utf8');

  assert.match(liveData, /isMissingColumn\(error, 'host_name'\)/);
  assert.match(liveData, /body\.status = body\.is_live \? 'live' : 'ended'/);
  assert.match(liveData, /profile\?\.name \|\| profile\?\.username \|\| 'MilkyWay'/);
  assert.match(studio, /withLiveStatusFallback/);
  assert.match(roomApi, /select=id,host_id,title,scope,is_live/);
  assert.match(roomApi, /select=id,host_id,title,scope,status/);
  assert.match(tokenApi, /select=host_id,scope,status/);
  assert.match(accountApi, /status=eq\.live/);
  assert.match(edge, /status=eq\.live/);
  assert.doesNotMatch(edge, /select=[^'`]*host_name/);
  assert.match(migration, /add column if not exists host_name text/);
  assert.match(migration, /add column if not exists is_live boolean/);
  assert.match(migration, /lower\(status::text\) = ''live''/);
  assert.match(migration, /alter column is_live set not null/);
  assert.match(migration, /notify pgrst, 'reload schema'/);
  assert.match(generator, /mw_repair_add\('mw_video_live_sessions', 'host_name'/);
  assert.match(generator, /mw_repair_add\('mw_video_live_sessions', 'is_live'/);
  assert.match(generator, /writeFileSync\(bootstrapTarget, sql\)/);
  assert.match(repair, /mw_repair_add\('mw_video_live_sessions', 'host_name'/);
  assert.match(bootstrap, /mw_repair_add\('mw_video_live_sessions', 'is_live'/);
  assert.match(repair, /-- supabase\/migrations\/20261104_milkyway_live_session_schema_compat\.sql/);
  assert.match(bootstrap, /-- supabase\/migrations\/20261104_milkyway_live_session_schema_compat\.sql/);
});

test('Orbit, Nova and Connections horizontal shortcuts use axis-locked captured gestures', () => {
  const main = readFileSync(new URL('../milkyway/app/main.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../milkyway/app/ui/feed-view.js', import.meta.url), 'utf8');
  const pager = readFileSync(new URL('../milkyway/app/ui/pager.js', import.meta.url), 'utf8');

  assert.match(feed, /onHorizontalSwipe: \(direction, post\)/);
  assert.match(feed, /direction === 'left'\) this\.hooks\.openProfile/);
  assert.match(feed, /else this\.hooks\.openFollowers\?\./);
  assert.match(pager, /#bindGestures\(\)/);
  assert.match(pager, /root\.addEventListener\('pointerdown'/);
  assert.match(pager, /Math\.abs\(dy\) > Math\.abs\(dx\) \? 'y' : 'x'/);
  assert.match(main, /document\.addEventListener\('pointerdown', beginSwipeBack, \{ capture: true, passive: true \}\)/);
  assert.match(main, /document\.addEventListener\('pointerup', finishSwipeBack, \{ capture: true, passive: true \}\)/);
  assert.match(main, /dx >= dy \* 1\.25/);
  assert.match(main, /dy > dx \* 1\.15/);
  assert.match(main, /profileView\(\)\.then\(view => view\.close\(\)\)/);
  assert.match(main, /followersView\(\)\.then\(view => view\.sheet\.close\(\)\)/);
  assert.doesNotMatch(main, /\.profile-grid/);
});
