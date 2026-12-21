import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';

export const SCOPES = ['https://www.googleapis.com/auth/gmail.send'];
export const EMAIL_SUBJECT = 'New Medicine Added – MEDICARE';

export interface MedicineMailItem {
  name: string;
  dose: string;
  time12: string;
  time24: string;
  dateAdded: string;
}

export interface SendMailPayload {
  to: string;
  accountName: string;
  notificationId: string;
  items: MedicineMailItem[];
}

export interface MailAuthState {
  connected: boolean;
  email: string | null;
  displayName: string | null;
  smtpConfigured: boolean;
}

export interface SendMailResult {
  ok: boolean;
  duplicate?: boolean;
  provider?: string;
  messageId?: string | null;
  message?: string;
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}

// Keep OAuth access token strictly in memory — never persist in localStorage/sessionStorage.
let isSigningIn = false;
let cachedAccessToken: string | null = null;
let currentUser: User | null = null;
let smtpConfigured = false;

type Listener = (state: MailAuthState) => void;
const listeners = new Set<Listener>();

function getState(): MailAuthState {
  return {
    connected: Boolean(cachedAccessToken && currentUser),
    email: currentUser?.email ?? null,
    displayName: currentUser?.displayName ?? null,
    smtpConfigured,
  };
}

function notify() {
  const snapshot = getState();
  listeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {
      // Ignore subscriber errors
    }
  });
}

onAuthStateChanged(auth, (user) => {
  if (user) {
    currentUser = user;
    if (!cachedAccessToken && !isSigningIn) {
      cachedAccessToken = null;
    }
  } else {
    currentUser = null;
    cachedAccessToken = null;
  }
  notify();
});

export async function refreshMailStatus(): Promise<MailAuthState> {
  try {
    const response = await fetch('/api/mail-status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (response.ok) {
      const data = (await response.json()) as {
        smtpConfigured?: boolean;
      };
      smtpConfigured = Boolean(data.smtpConfigured);
    }
  } catch {
    smtpConfigured = false;
  }
  notify();
  return getState();
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isValidEmail(email: string): boolean {
  return email.length <= 120 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

export interface StoredUserSettings {
  accountId: string;
  email: string;
  emailNotificationsEnabled: boolean;
  updatedAt?: string;
}

export async function fetchUserSettings(accountId: string): Promise<StoredUserSettings | null> {
  try {
    const response = await fetch(
      `/api/user-settings?accountId=${encodeURIComponent(accountId)}`,
      { method: 'GET', headers: { Accept: 'application/json' } }
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { ok?: boolean; settings?: StoredUserSettings | null };
    return data.ok ? data.settings ?? null : null;
  } catch {
    return null;
  }
}

export async function saveUserSettings(
  payload: Partial<StoredUserSettings> & { accountId: string }
): Promise<StoredUserSettings> {
  const response = await fetch('/api/user-settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data: { ok?: boolean; settings?: StoredUserSettings; error?: string } = {};
  try {
    data = (await response.json()) as typeof data;
  } catch {
    data = {};
  }
  if (!response.ok || !data.ok || !data.settings) {
    throw new Error(data.error || 'Could not save settings on the server.');
  }
  return data.settings;
}

export async function connectGmail(): Promise<MailAuthState> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Could not obtain permission to send email. Please try again.');
    }
    cachedAccessToken = credential.accessToken;
    currentUser = result.user;
    notify();
    return getState();
  } finally {
    isSigningIn = false;
  }
}

export async function disconnectGmail(): Promise<void> {
  await auth.signOut();
  cachedAccessToken = null;
  currentUser = null;
  notify();
}

export function buildMedicineEmailPreview(payload: SendMailPayload): {
  subject: string;
  body: string;
} {
  const accountLabel = cleanHeader(payload.accountName || 'Patient');
  const heading =
    payload.items.length === 1
      ? 'New Medicine Added'
      : `${payload.items.length} New Medicines Added`;

  const lines = payload.items.map(
    (item, idx) =>
      `${payload.items.length > 1 ? `${idx + 1}. ` : ''}Medicine: ${item.name}${
        item.dose ? ` (${item.dose})` : ''
      }\nTime: ${item.time12} (${item.time24})\nDate Added: ${item.dateAdded}`
  );

  const body = [
    'MEDICARE by ZENVORA',
    heading,
    '',
    'Hello,',
    `Saved to the reminder schedule for ${accountLabel}.`,
    '',
    ...lines,
    '',
    'Confirmation: Your reminder alarm is active. Please take each dose on time and press Stop on your device to confirm it.',
  ].join('\n');

  return { subject: EMAIL_SUBJECT, body };
}

export async function sendMedicineEmail(payload: SendMailPayload): Promise<SendMailResult> {
  const recipient = cleanHeader(payload.to);
  if (!isValidEmail(recipient)) {
    throw new Error('Please enter a valid email address.');
  }
  if (!payload.items.length) {
    throw new Error('No medicine details to send.');
  }
  if (!payload.notificationId) {
    throw new Error('Missing notification ID.');
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (cachedAccessToken) {
    headers.Authorization = `Bearer ${cachedAccessToken}`;
  }

  const response = await fetch('/api/send-medicine-email', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      to: recipient,
      accountName: payload.accountName,
      notificationId: payload.notificationId,
      items: payload.items,
    }),
  });

  let data: {
    ok?: boolean;
    duplicate?: boolean;
    provider?: string;
    messageId?: string | null;
    message?: string;
    error?: string;
    code?: string;
  } = {};
  try {
    data = (await response.json()) as typeof data;
  } catch {
    data = {};
  }

  if (response.status === 401) {
    cachedAccessToken = null;
    notify();
    const err = new Error(
      data.error || 'Your Google session expired. Please sign in again to send emails.'
    ) as Error & { code?: string };
    err.code = 'AUTH_REQUIRED';
    throw err;
  }

  if (!response.ok || !data.ok) {
    const err = new Error(
      data.error || 'Could not send email notification. Please try again.'
    ) as Error & { code?: string };
    err.code = data.code || 'SEND_FAILED';
    throw err;
  }

  return {
    ok: true,
    duplicate: Boolean(data.duplicate),
    provider: data.provider,
    messageId: data.messageId ?? null,
    message: data.message,
  };
}

export function subscribeGmailAuth(listener: Listener): () => void {
  listeners.add(listener);
  listener(getState());
  return () => {
    listeners.delete(listener);
  };
}

export const mediqueMailApi = {
  getState,
  refreshStatus: refreshMailStatus,
  connect: connectGmail,
  disconnect: disconnectGmail,
  subscribe: subscribeGmailAuth,
  preview: buildMedicineEmailPreview,
  send: sendMedicineEmail,
  fetchSettings: fetchUserSettings,
  saveSettings: saveUserSettings,
  isValidEmail,
};

declare global {
  interface Window {
    MediqueMail?: typeof mediqueMailApi;
  }
}

window.MediqueMail = mediqueMailApi;
window.dispatchEvent(new Event('medique-mail-ready'));
void refreshMailStatus();
