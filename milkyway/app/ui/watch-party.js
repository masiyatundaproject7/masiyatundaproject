// Synchronized media playback shared by everyone in a DM or group.
import { auth, accessToken, supabase } from '../core/net.js';
import { config } from '../config.js';
import { bus } from '../core/events.js';
import { t } from '../core/i18n.js';
import { h, toast } from './dom.js';
import { Sheet } from './sheet.js';
import { mediaInfo } from '../core/media-files.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const VIDEO_FILE = /\.(?:mp4|webm|ogv|m4v|mov|3gp|3g2)$/i;
const AUDIO_FILE = /\.(?:mp3|m4a|aac|wav|ogg|opus|flac)$/i;
const YOUTUBE_ID = /^[\w-]{11}$/;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

let youtubeApi;

export function watchableUrl(text = '') {
  const candidates = String(text).match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (const candidate of candidates) {
    const parsed = normalizeWatchUrl(candidate.replace(/[),.!?;:]+$/, ''));
    if (parsed && parsed.type !== 'link') return parsed.url;
  }
  return '';
}

function normalizeWatchUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let videoId = '';
  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0] || '';
  } else if (['youtube.com', 'm.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (url.pathname === '/watch') videoId = url.searchParams.get('v') || '';
    else if (['embed', 'shorts', 'live'].includes(parts[0])) videoId = parts[1] || '';
  }
  if (YOUTUBE_ID.test(videoId)) {
    return { url: `https://www.youtube-nocookie.com/embed/${videoId}`, type: 'youtube', videoId };
  }
  if (VIDEO_FILE.test(url.pathname)) return { url: url.href, type: 'video' };
  if (AUDIO_FILE.test(url.pathname)) return { url: url.href, type: 'audio' };
  if (host === 'instagram.com' || host.endsWith('.instagram.com')
      || host === 'facebook.com' || host.endsWith('.facebook.com')
      || host === 'fb.watch') {
    return { url: url.href, type: 'external', title: host };
  }
  return { url: url.href, type: 'link', title: host };
}

function getYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (youtubeApi) return youtubeApi;

  youtubeApi = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-mw-youtube-api]');
    const timeout = setTimeout(() => {
      youtubeApi = null;
      reject(new Error(t('watchPlayerFailed')));
    }, 15_000);
    const previousReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      try { previousReady?.(); } catch (error) {
        console.warn('[watch-party] existing YouTube ready handler failed', error);
      }
      if (window.YT?.Player) resolve(window.YT);
      else {
        youtubeApi = null;
        reject(new Error(t('watchPlayerFailed')));
      }
    };
    const script = existing || h('script', {
      src: 'https://www.youtube.com/iframe_api',
      async: true,
      'data-mw-youtube-api': '',
    });
    script.addEventListener('error', () => {
      clearTimeout(timeout);
      youtubeApi = null;
      reject(new Error(t('watchPlayerFailed')));
    }, { once: true });
    if (!existing) document.head.append(script);
  });
  return youtubeApi;
}

export class WatchParty {
  constructor() {
    this.channel = null;
    this.connected = false;
    this.roomGeneration = 0;
    this.party = null;
    this.applyingRemote = false;
    this.applyingUntil = 0;
    this.player = null;
    this.playerKind = '';
    this.playerTimer = 0;
    this.sampleTime = null;
    this.sampleAt = 0;
    this.lastSyncAt = 0;
    this.roomId = '';
    this.roomType = '';
    this.youtubeApi = null;

    this.url = h('input', {
      class: 'field watch-party-url',
      type: 'url',
      inputmode: 'url',
      autocomplete: 'url',
      placeholder: t('watchLinkPlaceholder'),
      'aria-label': t('watchLinkPlaceholder'),
    });
    this.titleInput = h('input', {
      class: 'field watch-party-title-input',
      type: 'text',
      maxlength: '120',
      placeholder: t('watchTitlePlaceholder'),
      'aria-label': t('watchTitlePlaceholder'),
      onchange: () => this._updateTitle().catch(error => this._report(error)),
    });
    this.mediaTitle = h('p', { class: 'watch-party-title', hidden: true });
    this.status = h('p', { class: 'watch-party-status', role: 'status', 'aria-live': 'polite' });
    this.playerBox = h('div', { class: 'watch-party-player', hidden: true });
    this.startButton = h('button', { class: 'pill-btn hot', type: 'submit' }, t('watchStart'));
    this.startButton.disabled = true;
    this.endButton = h('button', {
      class: 'pill-btn',
      type: 'button',
      hidden: true,
      onclick: () => this._endParty().catch(error => this._report(error)),
    }, t('watchEnd'));
    this.takeControl = h('button', {
      class: 'pill-btn',
      type: 'button',
      hidden: true,
      onclick: () => this._takeControl().catch(error => this._report(error)),
    }, t('watchTakeControl'));
    this.closeButton = h('button', {
      class: 'icon-btn watch-party-close',
      type: 'button',
      'aria-label': t('dismiss'),
      title: t('dismiss'),
      onclick: () => this.sheet.close(),
    }, '×');
    this.form = h('form', {
      class: 'watch-party-form',
      onsubmit: event => {
        event.preventDefault();
        this._startParty().catch(error => this._report(error));
      },
    }, this.url, this.titleInput, this.startButton);

    this.launchGrid = h('div', {
      class: 'watch-party-launchers',
      role: 'group',
      'aria-label': t('watchLaunchPlatforms'),
    }, ...[
      ['https://www.youtube.com/', 'watchYouTube', 'youtube'],
      ['https://www.facebook.com/', 'watchFacebook', 'facebook'],
      ['https://www.instagram.com/', 'watchInstagram', 'instagram'],
    ].map(([href, key, platform]) => h('a', {
      class: `watch-launch-card watch-launch-${platform}`,
      href,
      target: '_blank',
      rel: 'noopener noreferrer',
    }, h('span', {
      class: 'watch-launch-mark',
      'aria-hidden': 'true',
    }, platform === 'youtube' ? '▶' : platform === 'facebook' ? 'f' : '◎'),
    h('span', {}, t(key)))));

    this.customLaunchInput = h('input', {
      class: 'field',
      type: 'url',
      inputmode: 'url',
      autocomplete: 'url',
      placeholder: t('watchCustomLinkPlaceholder'),
      'aria-label': t('watchCustomLinkPlaceholder'),
    });
    this.customLaunch = h('form', {
      class: 'watch-party-custom-launch',
      onsubmit: event => {
        event.preventDefault();
        const parsed = normalizeWatchUrl(this.customLaunchInput.value);
        if (!parsed) {
          toast(t('watchInvalidLink'));
          return;
        }
        window.open(parsed.url, '_blank', 'noopener,noreferrer');
      },
    }, this.customLaunchInput, h('button', { class: 'pill-btn', type: 'submit' }, t('watchLaunchLink')));

    this.uploadInput = h('input', {
      class: 'watch-party-file',
      type: 'file',
      accept: 'video/*,audio/*',
      hidden: true,
      'aria-label': t('watchUploadMedia'),
      onchange: () => {
        const file = this.uploadInput.files?.[0];
        this.uploadInput.value = '';
        if (file) this._uploadSelected(file).catch(error => {
          this.uploadProgress.hidden = true;
          this.uploadProgressLabel.textContent = '';
          this.uploadButton.disabled = !this.connected;
          this.startButton.disabled = !this.connected;
          toast(error?.message || t('watchUploadFailed'));
          console.error('[watch-party] media upload setup failed', error);
        });
      },
    });
    this.uploadButton = h('button', {
      class: 'pill-btn watch-party-upload',
      type: 'button',
      onclick: () => this.uploadInput.click(),
    }, t('watchUploadMedia'));
    this.uploadProgress = h('div', {
      class: 'watch-party-progress',
      role: 'progressbar',
      'aria-label': t('watchUploadProgress'),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '0',
      hidden: true,
    }, h('span', {}));
    this.uploadProgressLabel = h('span', {
      class: 'watch-party-upload-label',
      role: 'status',
      'aria-live': 'polite',
    });
    this.root = h('section', { class: 'watch-party', 'aria-label': t('watchTogether') },
      h('div', { class: 'watch-party-top' }, this.status, this.takeControl, this.endButton, this.closeButton),
      this.form,
      this.launchGrid,
      this.customLaunch,
      h('div', { class: 'watch-party-upload-row' },
        this.uploadButton, this.uploadInput, this.uploadProgress, this.uploadProgressLabel),
      this.mediaTitle,
      this.playerBox);
    this.sheet = new Sheet({
      title: t('watchTogether'),
      className: 'watch-party-sheet',
      autoFocus: false,
    });
    this.sheet.body.append(this.root);
    bus.on('auth', () => this.leave().catch(error => this._report(error)));
  }

  async _updateTitle() {
    if (!this.party || !this.connected) return;
    const title = this.titleInput.value.trim().slice(0, 120) || new URL(this.party.url).hostname;
    await this._publish('title', { title });
  }

  async join(type, id) {
    if (!auth.signedIn() || !['dm', 'group'].includes(type) || !UUID.test(String(id || ''))) {
      await this.leave();
      return;
    }
    const generation = ++this.roomGeneration;
    try {
      await this._removeChannel();
      if (generation !== this.roomGeneration) return;
      this.roomId = String(id);
      this.roomType = type;
      const topic = type === 'dm'
        ? `mw-watch:dm:${[auth.userId, this.roomId].sort().join(':')}`
        : `mw-watch:group:${this.roomId}`;
      const client = await supabase();
      if (generation !== this.roomGeneration) return;
      const channel = client.channel(topic, {
        config: {
          private: true,
          broadcast: { ack: true, self: false },
          presence: { key: auth.userId },
        },
      });
      this.channel = channel;
      channel
        .on('broadcast', { event: 'watch-party' }, ({ payload }) => {
          this._receive(payload, generation).catch(error => this._report(error));
        })
        .on('presence', { event: 'sync' }, () => {
          try { this._presenceSync(generation); } catch (error) { this._report(error); }
        });

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (generation !== this.roomGeneration) resolve();
          else reject(new Error(t('watchConnectFailed')));
        }, 12_000);
        channel.subscribe(async status => {
          if (generation !== this.roomGeneration) {
            clearTimeout(timeout);
            resolve();
            return;
          }
          if (status === 'SUBSCRIBED') {
            try {
              const result = await channel.track({
                userId: auth.userId,
                party: this.party || null,
              });
              if (result !== 'ok') throw new Error(t('watchConnectFailed'));
              this.connected = true;
              this.startButton.disabled = false;
              this.uploadButton.disabled = false;
              this.endButton.disabled = false;
              this.takeControl.disabled = false;
              clearTimeout(timeout);
              if (!this.party) this.status.textContent = t('watchReady');
              resolve();
            } catch (error) {
              clearTimeout(timeout);
              reject(error);
            }
          } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
            this._setDisconnected();
            clearTimeout(timeout);
            reject(new Error(t('watchConnectFailed')));
          }
        });
      });
    } catch (error) {
      if (generation !== this.roomGeneration) return;
      console.error('[watch-party] optional realtime connection failed', error);
      await this.leave();
      this.status.textContent = t('watchConnectFailed');
    }
  }

  async leave() {
    ++this.roomGeneration;
    await this._removeChannel();
  }

  _setDisconnected() {
    this.connected = false;
    this.startButton.disabled = true;
    this.uploadButton.disabled = true;
    this.uploadProgress.hidden = true;
    this.uploadProgressLabel.textContent = '';
    this.endButton.disabled = true;
    this.takeControl.disabled = true;
  }

  async _removeChannel() {
    const channel = this.channel;
    this.channel = null;
    this._setDisconnected();
    this.roomId = '';
    this.roomType = '';
    this.party = null;
    if (this.sheet.isOpen) this.sheet.close();
    this.status.textContent = '';
    this.url.value = '';
    this.titleInput.value = '';
    this.mediaTitle.hidden = true;
    this._destroyPlayer();
    if (!channel) return;
    try {
      const client = await supabase();
      await client.removeChannel(channel);
    } catch (error) {
      console.warn('[watch-party] realtime channel cleanup failed', error);
    }
  }

  async startFromLink(value) {
    const parsed = normalizeWatchUrl(value);
    if (!parsed) {
      toast(t('watchInvalidLink'));
      return;
    }
    if (!this.connected) {
      toast(t('watchConnecting'));
      return;
    }
    try {
      this.sheet.open();
      this.url.value = parsed.url;
      this.titleInput.value = parsed.title || new URL(parsed.url).hostname;
      await this._publish('load', {
        url: parsed.url,
        kind: parsed.type,
        videoId: parsed.videoId || '',
        title: this.titleInput.value,
        position: 0,
        playing: false,
        hostId: auth.userId,
      });
    } catch (error) {
      this._report(error);
    }
  }

  openPanel() {
    if (this.sheet.isOpen) this.sheet.close();
    else {
      this.sheet.open();
      if (!this.party) this.url.focus({ preventScroll: true });
    }
  }

  _presenceSync(generation) {
    if (generation !== this.roomGeneration) return;
    const states = this.channel?.presenceState() || {};
    const parties = Object.values(states).flat()
      .map(meta => meta.party)
      .filter(party => party?.id && party?.url);
    const latest = parties.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))[0];
    if (latest && (!this.party || Number(latest.updatedAt) > Number(this.party.updatedAt))) {
      this._applyParty(latest);
    } else if (!parties.length && this.party) {
      this._clearParty(false);
    }
  }

  async _receive(payload, generation) {
    if (generation !== this.roomGeneration || payload?.senderId === auth.userId) return;
    if (payload?.type === 'close') {
      if (this.party && (payload.senderId !== this.party.hostId || payload.partyId !== this.party.id)) return;
      this._clearParty(true);
      return;
    }
    if (['load', 'control', 'title'].includes(payload?.type)) {
      if (this._applyParty(payload.party)) await this._trackParty(this.party);
    }
    if (['play', 'pause', 'seek', 'sync'].includes(payload?.type)) {
      if (!this.party) return;
      const party = {
        ...this.party,
        position: payload.position,
        playing: payload.type === 'play'
          || (payload.type !== 'pause' && Boolean(payload.playing)),
        updatedAt: payload.updatedAt,
      };
      if (this._applyParty(party)) await this._trackParty(this.party);
    }
  }

  async _publish(type, details = {}) {
    if (!this.connected || !this.channel) {
      if (type === 'load') {
        this.status.textContent = this.roomId ? t('watchConnecting') : t('watchChooseChat');
      }
      return false;
    }
    if (!this.party && type !== 'load') return false;
    const channel = this.channel;
    const generation = this.roomGeneration;
    const party = type === 'load'
      ? { ...details, id: crypto.randomUUID(), updatedAt: Date.now() }
      : { ...this.party, ...details, updatedAt: Date.now() };

    if (type === 'close') {
      try {
        await this._sendEvent({
          type,
          senderId: auth.userId,
          partyId: this.party?.id,
        }, channel);
        if (generation !== this.roomGeneration) return false;
        this._clearParty(true);
        return true;
      } catch (error) {
        if (generation === this.roomGeneration) toast(error?.message || t('watchSyncFailed'));
      }
      return false;
    }
    try {
      await this._sendEvent({ type, senderId: auth.userId, party }, channel);
      if (generation !== this.roomGeneration) return false;
      if (this._applyParty(party)) await this._trackParty(this.party, channel);
      return true;
    } catch (error) {
      if (generation === this.roomGeneration) toast(error?.message || t('watchSyncFailed'));
      return false;
    }
  }

  async _sendEvent(payload, channel = this.channel) {
    if (!channel) throw new Error(t('watchSyncFailed'));
    const result = await channel.send({
      type: 'broadcast',
      event: 'watch-party',
      payload,
    });
    if (result?.status !== 'ok') throw new Error(t('watchSyncFailed'));
  }

  async _trackParty(party, channel = this.channel) {
    if (!channel) return;
    const result = await channel.track({ userId: auth.userId, party });
    if (result !== 'ok') throw new Error(t('watchSyncFailed'));
  }

  async _startParty() {
    const parsed = normalizeWatchUrl(this.url.value);
    if (!parsed) {
      toast(t('watchInvalidLink'));
      return;
    }
    this.startButton.disabled = true;
    try {
      await this._publish('load', {
        url: parsed.url,
        kind: parsed.type,
        videoId: parsed.videoId || '',
        title: this.titleInput.value.trim().slice(0, 120)
          || parsed.title
          || new URL(parsed.url).hostname,
        position: 0,
        playing: false,
        hostId: auth.userId,
      });
    } finally {
      this.startButton.disabled = !this.connected;
    }
  }

  async _uploadSelected(file) {
    const generation = this.roomGeneration;
    const roomId = this.roomId;
    const roomType = this.roomType;
    const info = mediaInfo(file);
    if (!auth.userId || !roomId || !roomType || !this.connected) {
      this.status.textContent = t('watchConnecting');
      return;
    }
    if (!['video', 'audio'].includes(info.kind) || !info.type || file.size <= 0) {
      toast(t('watchUploadUnsupported'));
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      toast(t('watchUploadTooLarge'));
      return;
    }
    const token = await accessToken();
    if (!token) {
      toast(t('watchUploadSignIn'));
      return;
    }

    const id = crypto.randomUUID();
    const safeName = String(file.name || `${info.kind}.${info.extension || 'media'}`)
      .replace(/[^a-zA-Z0-9._-]/g, '-')
      .slice(-80);
    const path = `milkyway/${auth.userId}/watch/${roomType}/${roomId}/${id}-${safeName}`;
    const segments = path.split('/').map(encodeURIComponent).join('/');
    this.uploadButton.disabled = true;
    this.startButton.disabled = true;
    this.uploadProgress.hidden = false;
    this.uploadProgressLabel.textContent = t('watchUploadProgress');
    this._setUploadProgress(0);

    try {
      await this._uploadFile(segments, file, info.type, token);
      if (generation !== this.roomGeneration || this.roomId !== roomId || this.roomType !== roomType) {
        try {
          const client = await supabase();
          await client.storage.from('portfolio').remove([path]);
        } catch (error) {
          console.warn('[watch-party] stale upload cleanup failed', error);
        }
        return;
      }
      const client = await supabase();
      const publicUrl = client.storage.from('portfolio').getPublicUrl(path)?.data?.publicUrl;
      if (!publicUrl) throw new Error(t('watchUploadFailed'));
      const title = this.titleInput.value.trim().slice(0, 120) || safeName;
      this.url.value = publicUrl;
      this.titleInput.value = title;
      this.uploadProgressLabel.textContent = t('watchUploadReady');
      await this._publish('load', {
        url: publicUrl,
        kind: info.kind,
        title,
        videoId: '',
        position: 0,
        playing: false,
        hostId: auth.userId,
      });
    } catch (error) {
      this.uploadProgress.hidden = true;
      this.uploadProgressLabel.textContent = '';
      toast(error?.message || t('watchUploadFailed'));
      console.error('[watch-party] media upload failed', error);
    } finally {
      this.uploadButton.disabled = !this.connected;
      this.startButton.disabled = !this.connected;
    }
  }

  _uploadFile(encodedPath, file, contentType, token) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${config.supabase.url}/storage/v1/object/portfolio/${encodedPath}`);
      xhr.timeout = 180_000;
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('apikey', config.supabase.anonKey);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.setRequestHeader('x-upsert', 'false');
      xhr.upload.addEventListener('progress', event => {
        if (!event.lengthComputable) return;
        const percent = Math.min(100, Math.round(event.loaded / event.total * 100));
        this._setUploadProgress(percent);
        this.uploadProgressLabel.textContent = `${t('watchUploadProgress')} ${percent}%`;
      });
      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else {
          let message = '';
          try { message = JSON.parse(xhr.responseText)?.message || ''; } catch {}
          reject(new Error(message || t('watchUploadFailed')));
        }
      }, { once: true });
      xhr.addEventListener('error', () => reject(new Error(t('watchUploadFailed'))), { once: true });
      xhr.addEventListener('timeout', () => reject(new Error(t('watchUploadFailed'))), { once: true });
      xhr.addEventListener('abort', () => reject(new Error(t('watchUploadFailed'))), { once: true });
      xhr.send(file);
    });
  }

  _setUploadProgress(percent) {
    this.uploadProgress.setAttribute('aria-valuenow', String(percent));
    this.uploadProgress.firstElementChild.style.width = `${percent}%`;
  }

  _report(error, statusKey = 'watchSyncFailed') {
    console.error('[watch-party] operation failed', error);
    this.status.textContent = t(statusKey);
  }

  async _takeControl() {
    if (!this.party) return;
    await this._publish('control', { hostId: auth.userId });
  }

  async _endParty() {
    if (this.party?.hostId !== auth.userId) return;
    await this._publish('close');
  }

  _applyParty(party) {
    const parsed = normalizeWatchUrl(party?.url);
    const position = Number(party?.position);
    const updatedAt = Number(party?.updatedAt);
    if (!parsed
      || !UUID.test(String(party?.id || ''))
      || !UUID.test(String(party?.hostId || ''))
      || !Number.isFinite(position)
      || position < 0
      || position > 86_400
      || !Number.isFinite(updatedAt)) return false;
    if (this.party && updatedAt < Number(this.party.updatedAt)) return false;
    const isNew = this.party?.id !== party.id || this.party?.url !== parsed.url;
    const title = String(party.title || parsed.title || new URL(parsed.url).hostname).trim().slice(0, 120);
    this.party = { ...party, title, position, updatedAt, url: parsed.url, kind: parsed.type };
    if (!this.sheet.isOpen) this.sheet.open();
    this.url.value = parsed.url;
    this.titleInput.value = title;
    this.mediaTitle.textContent = title;
    this.mediaTitle.hidden = false;
    this.playerBox.hidden = false;
    this.status.textContent = party.hostId === auth.userId ? t('watchHosting') : t('watchViewing');
    this.endButton.hidden = party.hostId !== auth.userId;
    this.takeControl.hidden = party.hostId === auth.userId;
    this.endButton.disabled = !this.connected;
    this.takeControl.disabled = !this.connected;
    if (isNew) {
      this._destroyPlayer();
      this._createPlayer(parsed, this.party).catch(error => this._report(error));
    } else {
      this._syncPlayer(this.party);
    }
    return true;
  }

  async _createPlayer(parsed, party) {
    this.playerBox.replaceChildren();
    if (parsed.type === 'video' || parsed.type === 'audio') {
      const media = h(parsed.type, {
        class: 'watch-party-media',
        controls: true,
        playsinline: true,
        preload: 'metadata',
        src: parsed.url,
      });
      this.playerBox.append(media);
      this.player = media;
      this.playerKind = parsed.type;
      this._startSampler();
      media.addEventListener('loadedmetadata', () => this._syncPlayer(this.party));
      media.addEventListener('play', () => this._userAction('play'));
      media.addEventListener('pause', () => this._userAction('pause'));
      media.addEventListener('seeking', () => this._userAction('seek'));
      media.addEventListener('error', () => { this.status.textContent = t('watchPlayerFailed'); });
      this._syncPlayer(party);
      return;
    }
    if (parsed.type === 'external' || parsed.type === 'link') {
      const preview = h('div', { class: 'watch-party-link-preview' },
        h('span', { class: 'watch-party-link-mark', 'aria-hidden': 'true' }, '✦'),
        h('strong', {}, party.title || parsed.title || new URL(parsed.url).hostname),
        h('span', {}, new URL(parsed.url).hostname),
        h('a', {
          class: 'pill-btn hot',
          href: parsed.url,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, t('watchOpenLink')));
      this.playerBox.append(preview);
      this.playerKind = parsed.type;
      return;
    }

    const mount = h('div', { class: 'watch-party-youtube' });
    this.playerBox.append(mount);
    this.playerKind = 'youtube';
    try {
      const YT = await getYouTubeApi();
      if (this.party?.id !== party.id || !mount.isConnected) return;
      this.player = new YT.Player(mount, {
        videoId: parsed.videoId,
        playerVars: { playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onReady: () => this._syncPlayer(this.party),
          onStateChange: event => {
            const states = window.YT?.PlayerState || {};
            if (this.applyingRemote || Date.now() < this.applyingUntil) return;
            if (event.data === states.PLAYING) this._userAction('play');
            else if (event.data === states.PAUSED || event.data === states.ENDED) this._userAction('pause');
          },
          onError: () => { this.status.textContent = t('watchPlayerFailed'); },
        },
      });
      this._startSampler();
      this._syncPlayer(party);
    } catch (error) {
      if (this.party?.id === party.id) {
        this.status.textContent = t('watchPlayerFailed');
        this._report(error, 'watchPlayerFailed');
      }
    }
  }

  _syncPlayer(party) {
    if (!party || !this.player) return;
    try {
      const baseTime = Math.max(0, Number(party.position) || 0);
      const position = baseTime + (party.playing
        ? Math.max(0, Date.now() - Number(party.updatedAt || Date.now())) / 1000
        : 0);
      this.applyingRemote = true;
      this.applyingUntil = Date.now() + 1800;
      if (this.playerKind === 'video' || this.playerKind === 'audio') {
        if (Number.isFinite(this.player.duration)
          && Math.abs(this.player.currentTime - position) > 1.5) {
          this.player.currentTime = position;
        }
        if (party.playing) this.player.play().catch(() => {
          this.status.textContent = t('watchTapToPlay');
        });
        else this.player.pause();
      } else if (this.player.getPlayerState) {
        if (Math.abs(this.player.getCurrentTime() - position) > 1.5) {
          this.player.seekTo(position, true);
        }
        if (party.playing) this.player.playVideo();
        else this.player.pauseVideo();
      }
    } catch (error) {
      this._report(error, 'watchPlayerFailed');
    }
    setTimeout(() => { this.applyingRemote = false; }, 1200);
  }

  _userAction(type) {
    if (this.applyingRemote || Date.now() < this.applyingUntil || !this.party) return;
    const position = this._currentTime();
    this.sampleTime = position;
    this.sampleAt = Date.now();
    this.lastSyncAt = this.sampleAt;
    const playing = type === 'play'
      || (type !== 'pause' && this._isPlaying());
    this._publish(type, { position, playing }).catch(error => this._report(error));
  }

  _currentTime() {
    try {
      if (this.playerKind === 'video' || this.playerKind === 'audio') {
        return Number(this.player?.currentTime) || 0;
      }
      return Number(this.player?.getCurrentTime?.()) || 0;
    } catch {
      return Number(this.party?.position) || 0;
    }
  }

  _startSampler() {
    clearInterval(this.playerTimer);
    this.lastSyncAt = Date.now();
    this.playerTimer = setInterval(() => {
      if (!this.party || !this.player || this.applyingRemote || Date.now() < this.applyingUntil) return;
      const now = Date.now();
      const time = this._currentTime();
      const expectedAdvance = this.party.playing ? (now - this.sampleAt) / 1000 : 0;
      if (this.sampleTime != null
        && Math.abs(time - this.sampleTime - expectedAdvance) > 2.5) {
        this._userAction('seek');
      }
      if (this.party.hostId === auth.userId && now - this.lastSyncAt >= 5000) {
        this.lastSyncAt = now;
        this._publish('sync', {
          position: time,
          playing: this._isPlaying(),
        }).catch(error => this._report(error));
      }
      this.sampleTime = time;
      this.sampleAt = now;
    }, 1200);
  }

  _isPlaying() {
    try {
      if (this.playerKind === 'video' || this.playerKind === 'audio') {
        return !this.player.paused && !this.player.ended;
      }
      const state = window.YT?.PlayerState || {};
      return this.player?.getPlayerState?.() === state.PLAYING;
    } catch {
      return Boolean(this.party?.playing);
    }
  }

  _clearParty(remote) {
    if (remote && this.channel) {
      this._trackParty(null).catch(error => {
        console.warn('[watch-party] presence cleanup failed', error);
      });
    }
    this.party = null;
    this._destroyPlayer();
    this.playerBox.hidden = true;
    this.playerBox.replaceChildren();
    this.mediaTitle.hidden = true;
    this.mediaTitle.textContent = '';
    this.status.textContent = this.channel ? t('watchReady') : '';
    this.endButton.hidden = true;
    this.takeControl.hidden = true;
  }

  _destroyPlayer() {
    clearInterval(this.playerTimer);
    this.playerTimer = 0;
    try {
      if (['video', 'audio'].includes(this.playerKind) && this.player) {
        this.player.pause();
        this.player.removeAttribute('src');
        this.player.load();
      } else if (this.playerKind === 'youtube' && this.player?.destroy) {
        this.player.destroy();
      }
    } catch (error) {
      console.warn('[watch-party] player cleanup failed', error);
    }
    this.player = null;
    this.playerKind = '';
    this.sampleTime = null;
    this.sampleAt = 0;
    this.applyingRemote = false;
  }
}
