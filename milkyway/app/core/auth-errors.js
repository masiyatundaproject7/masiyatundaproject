import { t } from './i18n.js';

export function isDuplicateEmailError(error) {
  const message = String(error?.message || '');
  const code = String(error?.code || error?.error_code || '').toLowerCase();
  return code === 'user_already_exists' || code === 'email_exists'
    || /user already (?:registered|exists)|already been registered|email.{0,30}(already|exists|registered)|duplicate key.*email/i.test(message);
}

export function authErrorMessage(error) {
  const message = String(error?.message || '');
  const code = String(error?.code || error?.error_code || '').toLowerCase();
  for (const key of ['usernameReserved', 'usernameTaken', 'usernameRule', 'usernameGenerationFailed']) {
    if (message === t(key)) return t(key);
  }
  if (/username.*reserved|reserved.*username/i.test(message)) return t('usernameReserved');
  if (/username.*(duplicate|already exists)|duplicate key.*username/i.test(message)) return t('usernameTaken');
  if (/username.*3.?20|username.*lowercase/i.test(message)) return t('usernameRule');
  if (isDuplicateEmailError(error)) return t('authEmailAlreadyRegistered');
  if (code === 'email_not_confirmed' || /email not confirmed|email address.*not confirmed/i.test(message)) return t('authEmailNotConfirmed');
  if (/invalid login credentials|invalid credentials/i.test(message)) return t('authInvalidCredentials');
  if (/invalid email/i.test(message)) return t('authInvalidEmail');
  if (/password.*(weak|short|least|length|contain)/i.test(message) || code === 'weak_password') return t('passwordRule');
  if (/email.*(otp|token|link|confirmation).*(expired|invalid)|(?:otp|token|link).*(expired|invalid)/i.test(message)
    || /otp_expired|otp_disabled|invalid_token/i.test(code)) return t('authVerificationExpired');
  if (/too many requests|rate.?limit|email.*rate/i.test(message) || Number(error?.status) === 429) return t('authRateLimited');
  if (/access_denied|user cancelled|user canceled|request was denied/i.test(`${code} ${message}`)) return t('authCancelled');
  if (/failed to fetch|network|timeout|timed out|connection/i.test(message)) return t('authNetworkError');
  if (/user is banned|account.*(disabled|banned)/i.test(message)) return t('authAccountDisabled');
  return t('authGenericError');
}

export function normalizeAuthEmail(value) {
  return String(value || '').trim().toLowerCase();
}
