// A persistent, realtime push-to-talk room for direct conversations and groups.
import { inbox } from '../data/chats.js';
import { loadThread, onMessage, sendDirectMedia } from '../data/messages.js';
import { auth } from '../core/net.js';
import { bus } from '../core/events.js';
import { profiles } from '../data/profiles.js';
import {
  downloadGroupWalkie, isActiveGroupMember, loadGroups, loadGroupWalkieHistory, onGroupMessage, sendGroupWalkie,
} from '../data/groups.js';
import { t } from '../core/i18n.js';
import { formatDateTime, h, toast } from './dom.js';

const micIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.93V21h2v-3.07A7 7 0 0 0 19 11z"/></svg>';
const MAX_RECORDING_MS = 180_000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function audioMimeType() {
  if (typeof MediaRecorder !== 'function') return '';
  const formats = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'];
  return formats.find(type => MediaRecorder.isTypeSupported?.(type)) || '';
}

function audioFile(blob) {
  const extension = blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  const name = `walkie-talkie-${Date.now()}.${extension}`;
  if (typeof File === 'function') return new File([blob], name, { type: blob.type || 'audio/webm', lastModified: Date.now() });
  Object.defineProperty(blob, 'name', { value: name });
  return blob;
}

const formatDuration = value => {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};

const isWalkie = message => message?.message_type === 'voice_note'
  && message.view_once !== true
  && (Boolean(message.media_url) || message.media_metadata?.walkie === true);

export class WalkieTalkieView {
  constructor(root) {
    this.root = root;
    this.captureGeneration = 0;
    this.selectionGeneration = 0;
    this.groupGeneration = 0;
    this.recordingStarting = false;
    this.recording = null;
    this.releaseRequested = false;
    this.sending = false;
    this.lastHoldEvent = 0;
    this.groupUnsubscribe = null;
    this.directUnsubscribe = null;
    this.messages = new Map();
    this.cards = new Map();
    this.playbackUrls = new Map();
    this.activePlayback = null;
    this.queuedPlayback = null;

    this.target = h('select', {
      class: 'field walkie-target',
      'aria-label': t('walkieChooseChannel'),
      onchange: () => this.#selectionChanged(),
    }, h('option', { value: '' }, t('chooseConversation')));
    this.targetStatus = h('p', { class: 'walkie-channel-status', role: 'status', 'aria-live': 'polite' }, t('walkieChooseHint'));
    this.autoPlay = h('input', { type: 'checkbox', checked: true, 'aria-label': t('walkieAutoPlay') });
    this.autoPlay.addEventListener('change', () => {
      this.queuedPlayback = null;
      this.unlockAudio.hidden = true;
      this.#setStatus(this.autoPlay.checked ? t('walkieAutoPlayOn') : t('walkieAutoPlayOff'));
    });
    this.status = h('p', { class: 'walkie-status', role: 'status', 'aria-live': 'polite' });
    this.activeSpeaker = h('span', {}, t('walkieReady'));
    this.unlockAudio = h('button', {
      class: 'walkie-unlock',
      type: 'button',
      hidden: true,
      onclick: () => this.#resumeQueuedPlayback(),
    }, t('walkieEnableAudio'));
    this.time = h('span', { class: 'walkie-time', 'aria-live': 'off' });
    this.button = h('button', {
      class: 'walkie-talk-button',
      type: 'button',
      'aria-pressed': 'false',
      'aria-label': t('holdToTalk'),
      html: micIcon,
    }, h('span', {}, t('holdToTalk')));
    this.button.addEventListener('pointerdown', event => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      this.lastHoldEvent = Date.now();
      this.pointerId = event.pointerId;
      this.button.setPointerCapture?.(event.pointerId);
      this.#startHold();
    });
    this.button.addEventListener('pointerup', event => {
      if (event.pointerId !== this.pointerId) return;
      event.preventDefault();
      this.pointerId = null;
      this.lastHoldEvent = Date.now();
      this.#endHold();
    });
    this.button.addEventListener('pointercancel', event => {
      if (event.pointerId !== this.pointerId) return;
      this.pointerId = null;
      this.cancelRecording();
    });
    this.button.addEventListener('keydown', event => {
      if (![' ', 'Enter'].includes(event.key) || event.repeat) return;
      event.preventDefault();
      this.lastHoldEvent = Date.now();
      this.#startHold();
    });
    this.button.addEventListener('keyup', event => {
      if (![' ', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      this.lastHoldEvent = Date.now();
      this.#endHold();
    });
    this.button.addEventListener('click', () => {
      if (Date.now() - this.lastHoldEvent < 500) return;
      if (this.recording || this.recordingStarting) this.#endHold();
      else this.#startHold();
    });
    this.feed = h('ol', { class: 'walkie-feed', 'aria-live': 'polite', 'aria-relevant': 'additions' });
    this.count = h('span', { class: 'walkie-feed-count' });
    this.empty = h('div', { class: 'walkie-empty' },
      h('span', { class: 'walkie-empty-orbit', 'aria-hidden': 'true' }, '◌'),
      h('strong', {}, t('walkieNoTransmissions')),
      h('p', {}, t('walkieFeedHint')));
    this.feedState = h('div', { class: 'walkie-feed-state' }, this.empty);

    const header = h('header', { class: 'walkie-header' },
      h('div', { class: 'walkie-header-top' },
        h('div', { class: 'walkie-eyebrow' }, h('span', { class: 'walkie-live-dot', 'aria-hidden': 'true' }), t('walkieChannel')),
        h('button', {
          class: 'walkie-back',
          type: 'button',
          'data-nav': 'home',
          'aria-label': t('walkieBackToOrbit'),
        }, h('span', { 'aria-hidden': 'true' }, '✕'), h('span', {}, t('walkieBackToOrbit')))),
      h('h1', {}, t('walkieTalkie')),
      h('p', {}, t('walkiePageHint')));
    const channelCard = h('section', { class: 'walkie-channel-card', 'aria-label': t('walkieChannel') },
      h('div', { class: 'walkie-channel-copy' },
        h('span', { class: 'walkie-section-label' }, t('walkieSelectChannel')),
        this.targetStatus),
      this.target,
      h('label', { class: 'walkie-autoplay' }, this.autoPlay, h('span', {}, t('walkieAutoPlay'))));
    const talkCard = h('section', { class: 'walkie-talk-card', 'aria-label': t('holdToTalk') },
      h('div', { class: 'walkie-signal-ring', 'aria-hidden': 'true' }),
      h('div', { class: 'walkie-active-label' }, h('span', { class: 'walkie-receive-dot', 'aria-hidden': 'true' }), this.activeSpeaker),
      this.button,
      this.time,
      h('p', { class: 'walkie-talk-hint' }, t('walkiePressHint')),
      this.status,
      this.unlockAudio);
    const feedHeader = h('div', { class: 'walkie-feed-heading' },
      h('div', {}, h('span', { class: 'walkie-section-label' }, t('walkieHistory')),
        h('h2', {}, t('walkieTransmissions'))),
      this.count);
    this.root.replaceChildren(h('div', { class: 'walkie-page' }, header, channelCard, talkCard,
      h('section', { class: 'walkie-history', 'aria-label': t('walkieHistory') },
        feedHeader, this.feedState, this.feed)));

    addEventListener('blur', () => this.cancelRecording());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.cancelRecording();
        this.#pausePlayback();
      }
    });
    bus.on('auth', () => {
      this.cancelRecording();
      this.#stopListening();
      this.messages.clear();
      this.#clearPlayback();
      this.#renderFeed();
      this.target.replaceChildren(h('option', { value: '' }, t('chooseConversation')));
      this.target.value = '';
      this.targetStatus.textContent = t('walkieChooseHint');
      this.#updateControls();
    });
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function') {
      this.status.textContent = t('recordingFailed');
    }
    this.#updateControls();
  }

  async open(person = null) {
    this.cancelRecording();
    this.#stopListening();
    this.#clearPlayback();
    this.status.textContent = t('loading');
    const generation = ++this.selectionGeneration;
    const requestedTarget = person?.id ? `dm:${person.id}` : this.target.value;
    if (!auth.signedIn()) {
      this.status.textContent = t('signInToContinue');
      this.#updateControls();
      return;
    }
    try {
      await inbox.load();
      const [roomsResult, groupsResult] = await Promise.allSettled([inbox.refresh(), loadGroups()]);
      if (generation !== this.selectionGeneration) return;
      const rooms = roomsResult.status === 'fulfilled' ? roomsResult.value || inbox.value || [] : inbox.value || [];
      const groups = groupsResult.status === 'fulfilled' ? groupsResult.value || [] : [];
      if (groupsResult.status === 'rejected') console.warn('[walkie] group channels could not be loaded', groupsResult.reason);
      this.#renderTargets(rooms, groups, requestedTarget, person);
      if (groupsResult.status === 'rejected' && !rooms.length) {
        this.#setStatus(groupsResult.reason?.message || t('walkieLoadFailed'));
      }
    } catch (error) {
      if (generation !== this.selectionGeneration) return;
      this.#renderTargets(inbox.value || [], [], requestedTarget, person);
      this.#setStatus(error?.message || t('walkieLoadFailed'));
    }
  }

  close() {
    this.cancelRecording();
    this.#stopListening();
    this.#pausePlayback();
    this.queuedPlayback = null;
    this.unlockAudio.hidden = true;
  }

  cancelRecording() {
    this.captureGeneration++;
    this.recordingStarting = false;
    this.releaseRequested = false;
    this.pointerId = null;
    const capture = this.recording;
    if (capture) {
      capture.cancelled = true;
      if (capture.recorder.state !== 'inactive') capture.recorder.stop();
    }
    this.status.textContent = '';
    this.#resetControls();
  }

  #renderTargets(rooms, groups, requestedTarget = '', person = null) {
    const previous = requestedTarget || this.target.value;
    const dmRooms = (rooms || []).map(room => ({
      id: String(room.peer || ''),
      name: room.name || 'MilkyWay',
    })).filter(room => UUID.test(room.id));
    if (person?.id && UUID.test(String(person.id)) && !dmRooms.some(room => room.id === String(person.id))) {
      dmRooms.unshift({ id: String(person.id), name: person.name || person.username || 'MilkyWay' });
    }
    const activeGroups = (groups || []).filter(group => isActiveGroupMember(group));
    const options = [h('option', { value: '' }, t('chooseConversation'))];
    if (dmRooms.length) options.push(h('optgroup', { label: t('chats') },
      ...dmRooms.map(room => h('option', { value: `dm:${room.id}` }, `${t('chats')}: ${room.name}`))));
    if (activeGroups.length) options.push(h('optgroup', { label: t('groups') },
      ...activeGroups.map(group => h('option', { value: `group:${group.id}` }, group.name || t('groupChat')))));
    this.target.replaceChildren(...options);
    this.target.value = [...this.target.options].some(option => option.value === previous) ? previous : '';
    this.targetStatus.textContent = options.length > 1 ? t('walkieChooseHint') : t('noWalkieTargets');
    this.#selectionChanged();
  }

  #selectionChanged() {
    const [type, id] = this.target.value.split(':', 2);
    this.#stopListening();
    this.#clearPlayback();
    this.messages.clear();
    this.#renderFeed();
    this.queuedPlayback = null;
    this.unlockAudio.hidden = true;
    const generation = ++this.selectionGeneration;
    if (!id || !['dm', 'group'].includes(type)) {
      this.targetStatus.textContent = t('walkieChooseHint');
      this.status.textContent = '';
      this.activeSpeaker.textContent = t('walkieReady');
      this.#updateControls();
      return;
    }
    const label = this.target.selectedOptions[0]?.textContent || t('walkieChannel');
    this.targetStatus.textContent = `${t('walkieListening')}: ${label}`;
    this.status.textContent = t('loading');
    this.activeSpeaker.textContent = t('walkieReady');
    if (type === 'dm') {
      this.directPeer = id;
      this.directUnsubscribe = onMessage(event => this.#onDirectMessage(event, generation, id));
      loadThread(id).then(rows => {
        if (generation !== this.selectionGeneration || this.directPeer !== id) return;
        (rows || []).filter(isWalkie).forEach(message => this.messages.set(String(message.id), message));
        this.#renderFeed();
        this.status.textContent = '';
      }).catch(error => {
        if (generation !== this.selectionGeneration || this.directPeer !== id) return;
        this.#setStatus(error?.message || t('walkieLoadFailed'));
      });
    } else {
      this.groupId = id;
      this.groupUnsubscribe = onGroupMessage(event => this.#onGroupMessage(event, generation, id), id);
      loadGroupWalkieHistory(id).then(messages => {
        if (generation !== this.selectionGeneration || this.groupId !== id) return;
        (messages || []).filter(message => this.#isGroupWalkie(message, id)).forEach(message => {
          this.messages.set(String(message.id), message);
        });
        this.#renderFeed();
        this.status.textContent = '';
      }).catch(error => {
        if (generation !== this.selectionGeneration || this.groupId !== id) return;
        this.#setStatus(error?.message || t('walkieLoadFailed'));
      });
    }
    this.#updateControls();
  }

  #onDirectMessage(event, generation, peer) {
    const message = event?.message;
    if (generation !== this.selectionGeneration || this.directPeer !== peer || !message?.id) return;
    const isInConversation = (message.sender_id === auth.userId && message.receiver_id === peer)
      || (message.sender_id === peer && message.receiver_id === auth.userId);
    if (!isInConversation) return;
    if (event.type === 'DELETE') {
      this.messages.delete(String(message.id));
      this.#renderFeed();
      return;
    }
    if (!isWalkie(message)) return;
    const wasNew = !this.messages.has(String(message.id));
    this.messages.set(String(message.id), message);
    this.#renderFeed();
    if (wasNew && message.sender_id !== auth.userId) this.#setActiveSpeaker(message);
    if (wasNew && event.type === 'INSERT' && message.sender_id !== auth.userId && this.autoPlay.checked) {
      this.#playMessage(message.id, true);
    }
  }

  #isGroupWalkie(message, group) {
    return message?.group_id === group && message.media_metadata?.walkie === true
      && message.media_metadata?.storage_path === `${group}/${message.sender_id}/${message.id}`
      && isWalkie(message);
  }

  #onGroupMessage(event, generation, group) {
    const message = event?.message;
    if (generation !== this.selectionGeneration || this.groupId !== group || !message?.id || message.group_id !== group) return;
    if (event.type === 'DELETE') {
      this.messages.delete(String(message.id));
      this.#renderFeed();
      return;
    }
    if (!this.#isGroupWalkie(message, group)) return;
    const wasNew = !this.messages.has(String(message.id));
    this.messages.set(String(message.id), message);
    this.#renderFeed();
    if (wasNew && message.sender_id !== auth.userId) this.#setActiveSpeaker(message);
    if (wasNew && event.type === 'INSERT' && message.sender_id !== auth.userId && this.autoPlay.checked) {
      this.#playMessage(message.id, true);
    }
  }

  #stopListening() {
    this.groupGeneration++;
    this.groupUnsubscribe?.();
    this.groupUnsubscribe = null;
    this.directUnsubscribe?.();
    this.directUnsubscribe = null;
    this.groupId = '';
    this.directPeer = '';
  }

  #clearPlayback() {
    this.#pausePlayback();
    this.playbackUrls.forEach(url => URL.revokeObjectURL(url));
    this.playbackUrls.clear();
    this.cards.clear();
    this.activePlayback = null;
    this.queuedPlayback = null;
    this.unlockAudio.hidden = true;
  }

  #pausePlayback() {
    this.cards.forEach(card => card.audio.pause());
    this.activePlayback = null;
  }

  #renderFeed() {
    this.#pausePlayback();
    this.cards.clear();
    const messages = [...this.messages.values()]
      .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
    this.count.textContent = String(messages.length);
    this.feedState.hidden = messages.length > 0;
    this.feed.replaceChildren(...messages.map(message => this.#createCard(message)));
    const userIds = [...new Set(messages.map(message => String(message.sender_id || '')).filter(UUID.test.bind(UUID)))];
    if (userIds.length) {
      profiles.many(userIds).then(people => {
        for (const message of messages) {
          const card = this.cards.get(String(message.id));
          if (!card || message.sender_id === auth.userId) continue;
          const person = people.get(message.sender_id);
          card.sender.textContent = person?.name || 'MilkyWay';
          card.handle.textContent = person?.username ? `@${person.username}` : '';
        }
      }).catch(error => console.warn('[walkie] sender names could not be loaded', error));
    }
  }

  #createCard(message) {
    const own = message.sender_id === auth.userId;
    const profile = profiles.peek(message.sender_id) || {};
    const sender = h('strong', { class: 'walkie-sender' }, own ? t('you') : profile.name || 'MilkyWay');
    const handle = h('span', { class: 'walkie-handle' }, profile.username ? `@${profile.username}` : '');
    const meta = h('div', { class: 'walkie-message-meta' },
      h('time', { datetime: message.created_at || '' }, message.created_at ? formatDateTime(message.created_at) : ''),
      h('span', { class: 'walkie-duration' }, formatDuration(message.duration)));
    const audio = h('audio', { preload: 'none' });
    const play = h('button', {
      class: 'walkie-replay',
      type: 'button',
      'aria-label': t('walkieReplay'),
      onclick: () => {
        if (!audio.paused) { audio.pause(); return; }
        this.#playMessage(message.id, false);
      },
    }, '▶');
    const waveBars = Array.from({ length: 32 }, (_, index) => {
      const seed = String(message.id || '').charCodeAt(index % Math.max(String(message.id || '').length, 1)) || index + 9;
      const height = 18 + ((seed * (index + 7)) % 78);
      return h('i', { style: `--wave-height:${height}%` });
    });
    const wave = h('div', {
      class: 'walkie-wave',
      role: 'progressbar',
      'aria-label': t('walkiePlaybackProgress'),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '0',
      onclick: event => {
        if (!Number.isFinite(audio.duration) || !audio.duration) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        audio.currentTime = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * audio.duration;
      },
    }, h('span', { class: 'walkie-wave-track' }, ...waveBars),
    h('span', { class: 'walkie-wave-fill' }, ...waveBars.map(bar => bar.cloneNode())));
    audio.addEventListener('timeupdate', () => {
      const total = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(message.duration) || 0;
      const progress = total ? Math.min(100, audio.currentTime / total * 100) : 0;
      wave.style.setProperty('--walkie-progress', `${progress}%`);
      wave.setAttribute('aria-valuenow', String(Math.round(progress)));
    });
    audio.addEventListener('play', () => {
      play.textContent = 'Ⅱ';
      play.setAttribute('aria-label', t('walkiePause'));
      this.activePlayback = audio;
      this.#setActiveSpeaker(message);
    });
    audio.addEventListener('pause', () => {
      if (audio.ended) return;
      play.textContent = '▶';
      play.setAttribute('aria-label', t('walkieReplay'));
    });
    audio.addEventListener('ended', () => {
      play.textContent = '↻';
      play.setAttribute('aria-label', t('walkieReplay'));
      wave.style.setProperty('--walkie-progress', '100%');
      wave.setAttribute('aria-valuenow', '100');
      if (this.activePlayback === audio) {
        this.activePlayback = null;
        if (!this.recording && !this.sending) this.activeSpeaker.textContent = t('walkieReady');
      }
    });
    audio.addEventListener('error', () => {
      play.disabled = false;
      this.#setStatus(t('walkiePlaybackFailed'));
    });
    const card = h('li', { class: `walkie-transmission${own ? ' is-own' : ''}` },
      h('div', { class: 'walkie-transmission-top' },
        h('div', { class: 'walkie-sender-line' }, sender, handle),
        meta),
      h('div', { class: 'walkie-player-row' }, play, wave,
        h('span', { class: 'walkie-current-time' }, formatDuration(message.duration))),
      audio);
    this.cards.set(String(message.id), { audio, button: play, wave, sender, handle, message });
    return card;
  }

  async #playMessage(id, autoplay) {
    const card = this.cards.get(String(id));
    const message = this.messages.get(String(id));
    if (!card || !message) return;
    if (autoplay && !this.autoPlay.checked) return;
    if (this.activePlayback && this.activePlayback !== card.audio) this.activePlayback.pause();
    try {
      if (this.groupId && !card.audio.src) {
        let url = this.playbackUrls.get(String(id));
        if (!url) {
          const blob = await downloadGroupWalkie(this.groupId, message.sender_id, message.id);
          url = URL.createObjectURL(blob);
          this.playbackUrls.set(String(id), url);
        }
        card.audio.src = url;
      } else if (!card.audio.src && message.media_url) {
        card.audio.src = message.media_url;
      }
      if (!card.audio.src) throw new Error(t('walkiePlaybackFailed'));
      card.audio.currentTime = card.audio.ended ? 0 : card.audio.currentTime;
      await card.audio.play();
      this.queuedPlayback = null;
      this.unlockAudio.hidden = true;
      this.status.textContent = '';
    } catch (error) {
      if (error?.name === 'NotAllowedError') {
        this.queuedPlayback = String(id);
        this.unlockAudio.hidden = false;
        this.#setStatus(t('walkieTapToListen'));
        return;
      }
      this.#setStatus(error?.message || t('walkiePlaybackFailed'));
      console.warn('[walkie] transmission playback failed', error);
    }
  }

  #resumeQueuedPlayback() {
    const id = this.queuedPlayback;
    const card = this.cards.get(String(id));
    if (!card) {
      this.unlockAudio.hidden = true;
      return;
    }
    if (this.activePlayback && this.activePlayback !== card.audio) this.activePlayback.pause();
    card.audio.play().then(() => {
      this.queuedPlayback = null;
      this.unlockAudio.hidden = true;
      this.status.textContent = '';
    }).catch(error => {
      this.#setStatus(error?.message || t('walkiePlaybackFailed'));
    });
  }

  #setStatus(message) {
    this.status.textContent = message || '';
  }

  #setActiveSpeaker(message) {
    const profile = profiles.peek(message?.sender_id) || {};
    const speaker = message?.sender_id === auth.userId ? t('you') : profile.name || 'MilkyWay';
    this.activeSpeaker.textContent = `${t('walkieReceiving')}: ${speaker}`;
  }

  #updateControls() {
    const locked = this.recordingStarting || Boolean(this.recording) || this.sending;
    this.target.disabled = locked;
    this.button.disabled = !auth.signedIn() || !this.target.value || this.sending
      || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function';
  }

  #startHold() {
    if (this.recording || this.recordingStarting || this.sending) return;
    if (!auth.signedIn()) {
      this.#setStatus(t('signInToContinue'));
      return;
    }
    if (!this.target.value) {
      this.#setStatus(t('noWalkieTargets'));
      this.target.focus();
      return;
    }
    const [type, id] = this.target.value.split(':', 2);
    if (!id || !['dm', 'group'].includes(type)) return;
    const generation = ++this.captureGeneration;
    this.recordingStarting = true;
    this.releaseRequested = false;
    this.captureTarget = { type, id };
    this.activeSpeaker.textContent = t('walkieTransmitting');
    this.#setStatus(t('preparingRecording'));
    this.button.querySelector('span').textContent = t('releaseToSend');
    this.button.classList.add('is-recording');
    this.button.setAttribute('aria-pressed', 'true');
    this.#updateControls();
    navigator.vibrate?.(30);
    this.#capture(generation, this.captureTarget);
  }

  #endHold() {
    if (this.recordingStarting) {
      this.releaseRequested = true;
      this.#setStatus(t('releaseToSend'));
      return;
    }
    const capture = this.recording;
    if (capture && capture.recorder.state !== 'inactive') capture.recorder.stop();
  }

  async #capture(generation, target) {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== this.captureGeneration) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const mimeType = audioMimeType();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const capture = { recorder, stream, chunks: [], target, cancelled: false, failed: false };
      this.recording = capture;
      this.recordingStarting = false;
      this.status.textContent = '';
      capture.startedAt = Date.now();
      this.timer = setInterval(() => {
        const elapsed = Date.now() - capture.startedAt;
        const seconds = Math.floor(elapsed / 1000);
        this.time.textContent = formatDuration(seconds);
        if (elapsed >= MAX_RECORDING_MS && recorder.state !== 'inactive') recorder.stop();
      }, 250);
      recorder.addEventListener('dataavailable', event => {
        if (event.data?.size) capture.chunks.push(event.data);
      });
      recorder.addEventListener('error', () => {
        capture.failed = true;
        if (recorder.state !== 'inactive') recorder.stop();
        else this.#finishCapture(capture);
      }, { once: true });
      recorder.addEventListener('stop', () => this.#finishCapture(capture), { once: true });
      recorder.start(250);
      this.#updateControls();
      if (this.releaseRequested) {
        this.releaseRequested = false;
        recorder.stop();
      }
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation !== this.captureGeneration) return;
      this.recordingStarting = false;
      this.recording = null;
      this.status.textContent = '';
      this.#resetControls();
      toast(error?.message || t('recordingFailed'));
    }
  }

  #finishCapture(capture) {
    if (capture.finished) return;
    capture.finished = true;
    clearInterval(this.timer);
    capture.stream.getTracks().forEach(track => track.stop());
    const duration = Math.max(1, Math.round((Date.now() - capture.startedAt) / 1000));
    if (this.recording === capture) {
      this.recording = null;
      this.#resetControls();
    }
    if (capture.cancelled || capture.failed) return;
    const blob = new Blob(capture.chunks, { type: capture.recorder.mimeType || 'audio/webm' });
    if (!blob.size) {
      this.status.textContent = '';
      toast(t('recordingFailed'));
      return;
    }
    this.#send(audioFile(blob), capture.target, duration);
  }

  async #send(file, target, duration) {
    this.sending = true;
    this.#setStatus(t('sendingVoice'));
    this.activeSpeaker.textContent = t('walkieSending');
    this.#updateControls();
    try {
      if (target.type === 'dm') {
        await sendDirectMedia(target.id, { file, noteType: 'voice_note', duration, walkie: true });
      } else {
        const message = await sendGroupWalkie(target.id, file, duration);
        if (message && this.groupId === target.id) this.#receiveMessage(message, false);
      }
      this.#setStatus(t('walkieSent'));
      this.activeSpeaker.textContent = t('walkieReady');
    } catch (error) {
      this.#setStatus(error?.message || t('messageFailed'));
      toast(error?.message || t('messageFailed'));
    } finally {
      this.sending = false;
      if (!this.activePlayback) this.activeSpeaker.textContent = t('walkieReady');
      this.#updateControls();
    }
  }

  #receiveMessage(message, autoplay) {
    if (!message?.id) return;
    const wasNew = !this.messages.has(String(message.id));
    this.messages.set(String(message.id), message);
    this.#renderFeed();
    if (wasNew && autoplay && this.autoPlay.checked) this.#playMessage(message.id, true);
  }

  #resetControls() {
    clearInterval(this.timer);
    this.button.classList.remove('is-recording');
    this.button.setAttribute('aria-pressed', 'false');
    this.button.querySelector('span').textContent = t('holdToTalk');
    this.time.textContent = '';
    if (!this.sending && !this.activePlayback) this.activeSpeaker.textContent = t('walkieReady');
    this.#updateControls();
  }
}
