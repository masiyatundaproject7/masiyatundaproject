import { t } from '../core/i18n.js';
import { bus } from '../core/events.js';
import { profiles } from '../data/profiles.js';
import { searchPeople } from '../data/messages.js';
import { Sheet } from './sheet.js';
import { h, avatar } from './dom.js';

export class ProfileSearch {
  constructor({ openProfile }) {
    this.openProfile = openProfile;
    this.sheet = new Sheet({
      title: t('searchPeople'),
      className: 'profile-search-sheet',
      onClose: () => document.getElementById('profileSearch')?.setAttribute('aria-expanded', 'false'),
    });
    document.getElementById('profileSearch')?.setAttribute('aria-expanded', 'false');
    this.input = h('input', {
      class: 'field', type: 'search', placeholder: t('searchPeople'), autocomplete: 'off',
      autocapitalize: 'off', spellcheck: 'false', 'aria-label': t('searchPeople'),
    });
    this.results = h('div', { class: 'chat-list', 'aria-live': 'polite' });
    this.sheet.body.append(this.input, this.results);
    this.input.addEventListener('input', () => {
      this.request = (this.request || 0) + 1;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.#search(), 250);
    });
    bus.on('online', () => { if (this.sheet.isOpen) this.#search(!this.input.value.trim()); });
  }

  open() {
    clearTimeout(this.timer);
    this.request = (this.request || 0) + 1;
    this.input.value = '';
    this.results.replaceChildren();
    document.getElementById('profileSearch')?.setAttribute('aria-expanded', 'true');
    this.sheet.open();
    void this.#search(true);
    setTimeout(() => this.input.focus({ preventScroll: true }), 230);
  }

  async #search(recent = false) {
    const query = this.input.value.trim();
    const token = this.request = (this.request || 0) + 1;
    if (!recent && query.replace(/^@/, '').length < 2) {
      this.results.replaceChildren(...(query ? [h('p', { class: 'muted center' }, t('noResults'))] : []));
      return;
    }
    this.results.replaceChildren(h('p', { class: 'muted center' }, t('loading')));
    try {
      const people = await searchPeople(query, { recent });
      if (token !== this.request) return;
      profiles.prime(people);
      this.results.replaceChildren(...(people.length
        ? people.map(person => h('button', {
          class: 'chat-row', type: 'button',
          onclick: () => { this.sheet.close(); this.openProfile(person); },
        }, avatar(person, 40),
        h('div', { class: 'chat-text' }, h('b', {}, person.name), person.username ? h('span', { class: 'muted' }, `@${person.username}`) : null)))
        : [h('p', { class: 'muted center' }, t('noResults'))]));
    } catch (error) {
      if (token !== this.request) return;
      console.warn('[profiles] search failed', error);
      this.results.replaceChildren(
        h('p', { class: 'muted center' }, t('retry')),
        h('button', {
          class: 'pill-btn',
          type: 'button',
          onclick: () => this.#search(!this.input.value.trim()),
        }, t('retry')),
      );
    }
  }
}
