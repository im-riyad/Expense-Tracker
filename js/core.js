
'use strict';

/* ---------- constants ---------- */

export const CATS = [
  ['Food', '🍔'],
  ['Transport', '🚌'],
  ['Shopping', '🛍️'],
  ['Bills', '🧾'],
  ['Personal', '👤'],
  ['Smoke', '🚬'],
  ['Special Someone', '💗'],
  ['Dates', '🌹'],
  ['Other', '✨']
];

export const INCOME_CATS = [
  ['Job', '💼'],
  ['Business', '🏢'],
  ['Tuition', '🎓']
];

export const METHODS = [
  ['Cash', '💵'],
  ['bKash/Nagad', '📱'],
  ['Bank', '🏦']
];

export const CAT_IC = Object.fromEntries([
  ...CATS,
  ...INCOME_CATS
]);

export const K = {
  auth: 'xt_auth',
  data: 'xt_data',
  prefs: 'xt_prefs'
};

/* ---------- DOM helper ---------- */

export const $ = selector => document.querySelector(selector);

/* ---------- shared helpers ---------- */

export const esc = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[char]));

export const pad2 = number => String(number).padStart(2, '0');

export const dstr = date =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

export const today = () => dstr(new Date());

export const parseD = value => {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(year, month - 1, day);
};

export const money = amount =>
  '৳' + (Math.round(amount * 100) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });

export const uid = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- storage ---------- */

export const load = (key, fallback) => {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};

let notify = () => {};

export function setNotifier(callback) {
  notify = callback;
}

export const save = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    notify('Could not save – storage full or blocked');
    return false;
  }
};

/* ---------- saved preferences ---------- */

const savedPrefs = load(K.prefs, {});

/* ---------- category validation ---------- */

const isValidCategory = (category, type) => {
  const categories = type === 'income' ? INCOME_CATS : CATS;
  return categories.some(([name]) => name === category);
};

const getValidCategory = (category, type) => {
  if (isValidCategory(category, type)) {
    return category;
  }

  return type === 'income' ? 'Job' : 'Food';
};

/* ---------- shared application state ---------- */

const initialType = ['income', 'debt'].includes(savedPrefs.type) ? savedPrefs.type : 'expense';

export const state = {
  auth: load(K.auth, null),

  items: load(K.data, []),

  // Runtime-only encryption key.
  // Never persist this CryptoKey in localStorage.
  encryptionKey: null,

  prefs: Object.assign({
    cat: 'Food',
    incomeCat: 'Job',
    debtCat: 'Food',
    debtDirection: 'i-owe',
    method: 'Cash',
    type: 'expense',
    theme: 'light',
    autolock: 30,
    lastBackup: 0,
    fails: 0,
    lockUntil: 0
  }, savedPrefs),

  unlocked: false,
  bioAvail: false,
  noLockUntil: 0,
  histLimit: 150,
  tab: 'add',

  form: {
    amt: '',
    type: initialType,
    cat: getValidCategory(
      initialType === 'income'
        ? savedPrefs.incomeCat
        : initialType === 'debt'
          ? savedPrefs.debtCat
          : savedPrefs.cat,
      initialType
    ),
    method: METHODS.some(([name]) => name === savedPrefs.method)
      ? savedPrefs.method
      : 'Cash',
    direction: savedPrefs.debtDirection === 'owed-to-me' ? 'owed-to-me' : 'i-owe',
    editId: null
  },

  pinBuf: '',
  busy: false,
  hiddenAt: 0,
  cdTimer: null
};

/* ---------- theme system ---------- */

if (!['light', 'dark'].includes(state.prefs.theme)) {
  state.prefs.theme = 'light';
}

export function applyTheme(theme = state.prefs.theme) {
  const selectedTheme = theme === 'dark' ? 'dark' : 'light';

  state.prefs.theme = selectedTheme;

  document.documentElement.dataset.theme = selectedTheme;
  document.documentElement.style.colorScheme = selectedTheme;

  const themeColor = selectedTheme === 'dark'
    ? '#17191d'
    : '#f5f6f8';

  document.querySelectorAll('meta[name="theme-color"]').forEach(meta => {
    meta.setAttribute('content', themeColor);
    meta.removeAttribute('media');
  });

  return selectedTheme;
}

/* Apply the saved theme immediately during module initialization. */
applyTheme();

/* ---------- persistence shortcuts ---------- */

export const persist = () => save(K.data, state.items);

export const savePrefs = () => save(K.prefs, state.prefs);

export const saveAuth = () => save(K.auth, state.auth);
