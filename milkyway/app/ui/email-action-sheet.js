import { t } from '../core/i18n.js';
import { Sheet } from './sheet.js';
import { h } from './dom.js';

let nextSheetId = 0;

function inboxUrl(address, subject) {
  const domain = String(address || '').trim().toLowerCase().split('@').pop() || '';
  if (['gmail.com', 'googlemail.com'].includes(domain)) return 'https://mail.google.com/mail/u/0/';
  if (/^(?:outlook|hotmail|live|msn)\./.test(domain)) return 'https://outlook.live.com/mail/0/';
  if (domain.startsWith('yahoo.')) return 'https://mail.yahoo.com/';
  if (domain === 'icloud.com' || domain === 'me.com') return 'https://www.icloud.com/mail/';
  const recipient = encodeURIComponent(String(address || '').trim()).replace(/%40/gi, '@');
  return `mailto:${recipient}?subject=${encodeURIComponent(subject)}`;
}

export class EmailActionSheet {
  constructor() {
    this.sheet = new Sheet({ title: t('confirmEmailTitle'), className: 'auth-confirmation-sheet' });
    this.sheet.root.id = `mw-email-action-sheet-${++nextSheetId}`;
    this.copy = h('p', { class: 'auth-confirmation-copy' });
    this.address = h('p', { class: 'auth-confirmation-email' });
    this.fallback = h('p', { class: 'auth-confirmation-fallback' });
    this.openButton = h('a', {
      class: 'pill-btn hot wide auth-confirmation-open-email',
      href: 'mailto:',
    }, t('openEmailApp'));
    this.closeButton = h('button', {
      class: 'pill-btn auth-confirmation-later',
      type: 'button',
      onclick: () => this.sheet.close(),
    }, t('notNow'));
    this.sheet.body.append(
      this.copy,
      h('div', { class: 'auth-confirmation-address' },
        h('span', { class: 'auth-confirmation-address-label' }, t('email')),
        this.address),
      h('div', { class: 'auth-confirmation-actions' }, this.openButton, this.closeButton),
      this.fallback,
    );
  }

  open({ email, kind = 'confirm' } = {}) {
    const reset = kind === 'reset';
    const change = kind === 'change';
    const magic = kind === 'magic';
    const titleKey = reset ? 'resetEmailTitle' : change ? 'emailChangeTitle'
      : magic ? 'magicLinkTitle' : 'confirmEmailTitle';
    this.sheet.title = t(titleKey);
    this.copy.textContent = t(reset ? 'resetEmailInstructions'
      : change ? 'emailChangeInstructions' : magic ? 'magicLinkInstructions' : 'confirmEmailInstructions');
    this.address.textContent = String(email || '').trim();
    this.fallback.textContent = t(change ? 'emailChangeFallback'
      : magic ? 'magicLinkFallback' : 'confirmEmailFallback');
    this.openButton.href = inboxUrl(this.address.textContent, t(titleKey));
    if (/^https:\/\//i.test(this.openButton.href)) {
      this.openButton.target = '_blank';
      this.openButton.rel = 'noopener noreferrer';
    } else {
      this.openButton.removeAttribute('target');
      this.openButton.removeAttribute('rel');
    }
    this.sheet.open();
  }
}
