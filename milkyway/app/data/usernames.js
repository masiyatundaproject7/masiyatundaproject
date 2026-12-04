import { t } from '../core/i18n.js';

const RESERVED_USERNAMES = new Set([
  'admin', 'milkyway', 'masiyatunda', 'nova', 'support', 'official', 'moderator', 'system', 'orbit',
]);
const USERNAME_CONFUSABLES = new Map([
  ['а', 'a'], ['α', 'a'], ['е', 'e'], ['ε', 'e'], ['і', 'i'], ['ι', 'i'], ['ј', 'j'],
  ['ӏ', 'l'], ['ⅼ', 'l'], ['м', 'm'], ['μ', 'm'], ['н', 'h'], ['о', 'o'], ['ο', 'o'],
  ['р', 'p'], ['ρ', 'p'], ['с', 'c'], ['т', 't'], ['τ', 't'], ['у', 'y'], ['υ', 'y'],
  ['в', 'b'], ['β', 'b'], ['х', 'x'], ['χ', 'x'],
]);
const USERNAME_LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b' };
const EMAIL_PATTERN = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
const PHONE_PATTERN = /(^|[^\p{L}\p{N}])(\+?\d[\d\s().-]{5,}\d)(?=$|[^\p{L}\p{N}])/gu;

export const USERNAME_COOLDOWN_MS = 72 * 60 * 60 * 1000;
const USERNAME_PATTERN = /^[a-z0-9_](?:[a-z0-9._]{1,18}[a-z0-9_])$/;

function canonicalUsername(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[а-яα-ωіїјӏⅼмυнοрстувβхχ]/gu, char => USERNAME_CONFUSABLES.get(char) || char)
    .replace(/[01345678]/g, char => USERNAME_LEET[char])
    .replace(/[^a-z0-9]/g, '');
}

function withinOneEdit(left, right) {
  if (Math.abs(left.length - right.length) > 1) return false;
  let leftIndex = 0;
  let rightIndex = 0;
  let edits = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    if (left[leftIndex] === right[rightIndex]) {
      leftIndex++;
      rightIndex++;
      continue;
    }
    if (++edits > 1) return false;
    if (left.length === right.length) {
      if (left[leftIndex] === right[rightIndex + 1] && left[leftIndex + 1] === right[rightIndex]) {
        leftIndex += 2;
        rightIndex += 2;
      } else {
        leftIndex++;
        rightIndex++;
      }
    } else if (left.length > right.length) leftIndex++;
    else rightIndex++;
  }
  return true;
}

export function isRestrictedUsername(value) {
  const candidate = canonicalUsername(value);
  if (!candidate) return false;
  for (const reserved of RESERVED_USERNAMES) {
    const term = canonicalUsername(reserved);
    if (candidate.includes(term)) return true;
    for (let start = 0; start < candidate.length; start++) {
      for (let length = Math.max(1, term.length - 1); length <= term.length + 1; length++) {
        const fragment = candidate.slice(start, start + length);
        if (fragment.length === length && withinOneEdit(fragment, term)) return true;
      }
    }
  }
  return false;
}

export function containsPrivateContact(value) {
  const text = String(value || '');
  if (EMAIL_PATTERN.test(text)) return true;
  return [...text.matchAll(new RegExp(PHONE_PATTERN))].some(([, , phone]) => phone.replace(/\D/g, '').length >= 7);
}

export function safePublicText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(EMAIL_PATTERN, '')
    .replace(PHONE_PATTERN, (match, prefix, phone) =>
      phone.replace(/\D/g, '').length >= 7 ? `${prefix} ` : match)
    .replace(/\b(?:null|undefined)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function emailLocalPart(email) {
  const value = String(email || '').trim();
  const separator = value.lastIndexOf('@');
  return (separator > 0 ? value.slice(0, separator) : value).trim();
}

export function displayNameFromEmail(email) {
  const local = emailLocalPart(email).normalize('NFKC');
  const cleaned = local
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._+-]+/g, ' ')
    .replace(/\d+$/g, '')
    .replace(/[^\p{L}\p{M}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.replace(/[^\p{L}]/gu, '').length < 2) return t('defaultDisplayName');
  return cleaned.split(' ').map(word => {
    const lower = word.toLocaleLowerCase();
    return lower.replace(/^([\p{L}\p{M}])([\p{L}\p{M}'-]*)$/u, (_, first, rest) =>
      first.toLocaleUpperCase() + rest);
  }).join(' ');
}

export function authMetadataDisplayName(user) {
  const metadata = user?.user_metadata || {};
  const metadataName = [metadata.full_name, metadata.name, metadata.given_name, metadata.display_name]
    .find(value => typeof value === 'string' && safePublicText(value));
  return safePublicText(metadataName || '') || displayNameFromEmail(user?.email || '');
}

function usernameBase(value) {
  return String(value || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9._]+/g, '.')
    .replace(/[._]{2,}/g, '.').replace(/^[._]+|[._]+$/g, '')
    .slice(0, 20).replace(/[.]+$/g, '');
}

export function validUsername(value) {
  return typeof value === 'string'
    && value.length >= 3 && value.length <= 20
    && USERNAME_PATTERN.test(value)
    && !isRestrictedUsername(value);
}

export function usernameValidationMessage(value) {
  if (isRestrictedUsername(value)) return t('usernameReserved');
  if (typeof value !== 'string' || value.length < 3 || value.length > 20
    || !/^[a-z0-9_](?:[a-z0-9._]{1,18}[a-z0-9_])$/.test(value)) return t('usernameRule');
  return '';
}

export async function usernameAvailable(sb, username, excludeId = '') {
  const pattern = username.replace(/[\\%_]/g, '\\$&');
  const { data, error } = await sb.from('mw_profiles')
    .select('id').ilike('username', pattern).limit(20);
  if (error) throw error;
  return !(Array.isArray(data) ? data : []).some(row => String(row.id) !== String(excludeId));
}

function usernameSeed(source, email = '') {
  for (const value of [source, emailLocalPart(email), 'user']) {
    let base = usernameBase(value);
    if (!base) continue;
    if (base.length < 3) base = `${base}user`.slice(0, 20);
    if (!isRestrictedUsername(base)) return base;
  }
  return 'user';
}

async function usernameSuggestions(sb, source, { email = '', excludeId = '', limit = 3 } = {}) {
  const base = usernameSeed(source, email);
  const suggestions = [];
  for (let suffix = 0; suffix < 10_000 && suggestions.length < limit; suffix++) {
    const tail = suffix ? String(suffix + 1) : '';
    const candidate = `${base.slice(0, 20 - tail.length)}${tail}`;
    if (validUsername(candidate) && await usernameAvailable(sb, candidate, excludeId)) suggestions.push(candidate);
  }
  if (!suggestions.length) throw new Error(t('usernameGenerationFailed'));
  return suggestions;
}

export async function uniqueUsername(sb, source, { email = '', excludeId = '' } = {}) {
  const base = usernameSeed(source, email);

  for (let suffix = 0; suffix < 1_000_000; suffix++) {
    const tail = suffix ? String(suffix) : '';
    const candidate = `${base.slice(0, 20 - tail.length)}${tail}`;
    if (validUsername(candidate) && await usernameAvailable(sb, candidate, excludeId)) return candidate;
  }
  throw new Error(t('usernameGenerationFailed'));
}

export async function registrationIdentity(sb, {
  email, requestedUsername = '', requestedDisplayName = '', excludeId = '', suggestConflicts = false,
}) {
  const displayName = safePublicText(requestedDisplayName).slice(0, 80) || displayNameFromEmail(email);
  const requested = String(requestedUsername || '').trim().replace(/^@/, '').toLowerCase();
  if (requested) {
    const restricted = isRestrictedUsername(requested);
    if (suggestConflicts && (restricted || !validUsername(requested))) {
      const suggestions = await usernameSuggestions(sb, restricted ? displayName : requested, { email, excludeId });
      return { displayName, username: '', usernameAutoGenerated: false, suggestions, suggestionReason: restricted ? 'reserved' : 'invalid' };
    }
    if (validUsername(requested)) {
      if (await usernameAvailable(sb, requested, excludeId)) {
        return { displayName, username: requested, usernameAutoGenerated: false };
      }
      if (suggestConflicts) {
        const suggestions = await usernameSuggestions(sb, requested, { email, excludeId });
        return { displayName, username: '', usernameAutoGenerated: false, suggestions, suggestionReason: 'taken' };
      }
    }
  }
  const source = displayName === t('defaultDisplayName') ? emailLocalPart(email) : displayName;
  const username = await uniqueUsername(sb, source, { email, excludeId });
  return { displayName, username, usernameAutoGenerated: true };
}
