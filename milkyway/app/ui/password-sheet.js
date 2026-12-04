import { t } from '../core/i18n.js';
import { auth, supabase } from '../core/net.js';
import { Sheet } from './sheet.js';
import { h, icon } from './dom.js';

function passwordControl(input) {
  const toggle = h('button', {
    class: 'auth-password-toggle',
    type: 'button',
    'aria-label': t('showPassword'),
    'aria-pressed': 'false',
    onclick: () => {
      const visible = input.type === 'password';
      input.type = visible ? 'text' : 'password';
      toggle.setAttribute('aria-label', t(visible ? 'hidePassword' : 'showPassword'));
      toggle.setAttribute('aria-pressed', String(visible));
    },
  }, h('span', { html: icon.eye }));
  return h('div', { class: 'auth-password-field' }, input, toggle);
}

function hidePassword(input) {
  input.type = 'password';
  const toggle = input.parentElement.querySelector('button');
  toggle?.setAttribute('aria-label', t('showPassword'));
  toggle?.setAttribute('aria-pressed', 'false');
}

export class PasswordSheet {
  constructor() {
    this.sheet = new Sheet({ title: t('changePassword'), className: 'password-sheet' });
    this.password = h('input', {
      id: 'mw-new-password',
      class: 'field',
      type: 'password',
      autocomplete: 'new-password',
      minlength: '8',
      required: true,
      'aria-label': t('newPassword'),
    });
    this.confirmation = h('input', {
      id: 'mw-confirm-password',
      class: 'field',
      type: 'password',
      autocomplete: 'new-password',
      minlength: '8',
      required: true,
      'aria-label': t('confirmPassword'),
    });
    this.hint = h('p', { class: 'password-sheet-hint', hidden: true }, t('passwordRecoveryReady'));
    this.message = h('p', { class: 'password-sheet-message', role: 'status', 'aria-live': 'polite' });
    this.saveButton = h('button', { class: 'pill-btn hot', type: 'submit' }, t('save'));
    const cancelButton = h('button', {
      class: 'pill-btn',
      type: 'button',
      onclick: () => this.sheet.close(),
    }, t('cancel'));
    this.form = h('form', {
      class: 'stack password-form',
      novalidate: true,
      onsubmit: event => this.#save(event),
    },
    this.hint,
    h('div', { class: 'auth-field-wrap' },
      h('label', { class: 'auth-label', for: this.password.id }, t('newPassword')),
      passwordControl(this.password)),
    h('div', { class: 'auth-field-wrap' },
      h('label', { class: 'auth-label', for: this.confirmation.id }, t('confirmPassword')),
      passwordControl(this.confirmation)),
    this.message,
    h('div', { class: 'password-sheet-actions' }, this.saveButton, cancelButton));
    this.sheet.body.append(this.form);
  }

  open({ recovery = false } = {}) {
    this.sheet.title = t('changePassword');
    this.password.value = '';
    this.confirmation.value = '';
    hidePassword(this.password);
    hidePassword(this.confirmation);
    this.password.removeAttribute('aria-invalid');
    this.confirmation.removeAttribute('aria-invalid');
    this.message.textContent = '';
    this.message.classList.remove('is-success');
    this.hint.hidden = !recovery;
    this.saveButton.disabled = false;
    this.sheet.open();
  }

  async #save(event) {
    event.preventDefault();
    this.password.removeAttribute('aria-invalid');
    this.confirmation.removeAttribute('aria-invalid');
    this.message.classList.remove('is-success');
    if (this.password.value.length < 8) {
      this.password.setAttribute('aria-invalid', 'true');
      this.message.textContent = t('passwordRule');
      this.password.focus();
      return;
    }
    if (this.password.value !== this.confirmation.value) {
      this.confirmation.setAttribute('aria-invalid', 'true');
      this.message.textContent = t('passwordMismatch');
      this.confirmation.focus();
      return;
    }
    if (!auth.signedIn()) {
      this.message.textContent = t('passwordSessionRequired');
      return;
    }

    this.saveButton.disabled = true;
    this.message.textContent = t('loading');
    try {
      const sb = await supabase();
      const { error } = await sb.auth.updateUser({ password: this.password.value });
      if (error) throw error;
      this.password.value = '';
      this.confirmation.value = '';
      hidePassword(this.password);
      hidePassword(this.confirmation);
      this.message.textContent = t('passwordChanged');
      this.message.classList.add('is-success');
    } catch (error) {
      console.error('[auth] password update failed', error);
      this.message.textContent = t('passwordUpdateFailed');
    } finally {
      this.saveButton.disabled = false;
    }
  }
}

let sharedSheet;
export function openPasswordSheet(options) {
  sharedSheet ||= new PasswordSheet();
  sharedSheet.open(options);
  return sharedSheet;
}
