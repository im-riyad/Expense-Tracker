
(()=>{
  'use strict';

  /* ---------- constants & helpers ---------- */

  const CATS = [
    ['Food', '🍔'],
    ['Transport', '🚌'],
    ['Shopping', '🛍️'],
    ['Bills', '🧾'],
    ['Personal', '👤'],
    ['Other', '✨']
  ];

  const METHODS = [
    ['Cash', '💵'],
    ['bKash/Nagad', '📱'],
    ['Bank', '🏦']
  ];

  const CAT_IC = Object.fromEntries(CATS);
  const K = { auth: 'xt_auth', data: 'xt_data', prefs: 'xt_prefs' };

  const $ = s => document.querySelector(s);

  const esc = s => String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));

  const pad2 = n => String(n).padStart(2, '0');
  const dstr = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const today = () => dstr(new Date());
  const parseD = s => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  };

  const money = n => '৳' + (Math.round(n * 100) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  const load = (k, d) => {
    try {
      const v = localStorage.getItem(k);
      return v ? JSON.parse(v) : d;
    } catch {
      return d;
    }
  };

  const save = (k, v) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
      return true;
    } catch {
      toast('Could not save – storage full or blocked');
      return false;
    }
  };

  let tt;

  function toast(m) {
    const t = $('#toast');
    t.textContent = m;
    t.classList.add('on');
    clearTimeout(tt);
    tt = setTimeout(() => t.classList.remove('on'), 2400);
  }

  function wiggle(el) {
    el.classList.remove('shake');
    void el.offsetWidth;
    el.classList.add('shake');
  }

  /* ---------- state ---------- */

  let auth = load(K.auth, null);
  let items = load(K.data, []);

  let prefs = Object.assign({
    cat: 'Food',
    method: 'Cash',
    type: 'expense',
    autolock: 30,
    lastBackup: 0,
    fails: 0,
    lockUntil: 0
  }, load(K.prefs, {}));

  const persist = () => save(K.data, items);
  const savePrefs = () => save(K.prefs, prefs);
  const saveAuth = () => save(K.auth, auth);

  let unlocked = false;
  let bioAvail = false;
  let noLockUntil = 0;
  let histLimit = 150;
  let tab = 'add';

  const form = {
    amt: '',
    type: prefs.type,
    cat: prefs.cat,
    method: prefs.method,
    editId: null
  };

  /* ---------- crypto ---------- */

  const enc = new TextEncoder();
  const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const rnd = n => crypto.getRandomValues(new Uint8Array(n));

  function hasSecureCrypto() {
    return !!(
      window.isSecureContext
      && window.crypto
      && crypto.subtle
    );
  }

  async function hashPin(pin, salt) {
    if (!hasSecureCrypto()) {
      throw new Error('Secure PIN protection requires HTTPS or localhost.');
    }

    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(pin),
      'PBKDF2',
      false,
      ['deriveBits']
    );

    const bits = await crypto.subtle.deriveBits({
      name: 'PBKDF2',
      salt: unb64(salt),
      iterations: 150000,
      hash: 'SHA-256'
    }, key, 256);

    return b64(bits);
  }

  async function bioSupported() {
    try {
      return !!(
        window.isSecureContext
        && window.PublicKeyCredential
        && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
      );
    } catch {
      return false;
    }
  }

  async function bioRegister(email) {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: rnd(32),
        rp: { name: 'Expense Tracker' },
        user: {
          id: rnd(16),
          name: email,
          displayName: email
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 }
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          userVerification: 'required',
          residentKey: 'discouraged'
        },
        timeout: 60000,
        attestation: 'none'
      }
    });

    return b64(cred.rawId);
  }

  async function bioAuth() {
    await navigator.credentials.get({
      publicKey: {
        challenge: rnd(32),
        allowCredentials: [{
          type: 'public-key',
          id: unb64(auth.bio),
          transports: ['internal']
        }],
        userVerification: 'required',
        timeout: 60000
      }
    });
  }

  /* ---------- screens ---------- */

  function show(id) {
    ['setup', 'lock', 'main'].forEach(s => {
      $('#' + s).classList.toggle('on', s === id);
    });
  }

  function ask(title, msg, btns) {
    return new Promise(res => {
      const s = $('#sheet');

      s.innerHTML = `<div class="sh">
        <div class="sh-t">${esc(title)}</div>
        <div class="sh-m">${esc(msg)}</div>
        ${btns.map((b, i) => `<button class="sh-b ${b.cls || ''}" data-i="${i}">${esc(b.label)}</button>`).join('')}
      </div>`;

      s.classList.add('on');

      s.onclick = e => {
        const b = e.target.closest('[data-i]');

        if (b) {
          s.classList.remove('on');
          res(btns[b.dataset.i].v);
        } else if (e.target === s) {
          s.classList.remove('on');
          res(null);
        }
      };
    });
  }

  const CANCEL = { label: 'Cancel', v: null, cls: 'bold' };

  /* ---------- setup ---------- */

  $('#setupForm').addEventListener('input', e => {
    if (e.target.type === 'password') {
      e.target.value = e.target.value.replace(/\D/g, '');
    }
  });

  $('#setupForm').addEventListener('submit', async e => {
    e.preventDefault();

    const email = $('#suEmail').value.trim();
    const p1 = $('#suPin').value;
    const p2 = $('#suPin2').value;
    const m = $('#suMsg');

    m.textContent = '';

    if (!/^\S+@\S+\.\S+$/.test(email)) {
      return m.textContent = 'Enter a valid email';
    }

    if (!/^\d{4}$/.test(p1)) {
      return m.textContent = 'PIN must be exactly 4 digits';
    }

    if (p1 !== p2) {
      return m.textContent = 'PINs do not match';
    }

    if (!hasSecureCrypto()) {
      return m.textContent = 'Secure PIN protection requires HTTPS or localhost.';
    }

    try {
      let bio = null;
      let note = '';

      if ($('#suBio').checked && bioAvail) {
        try {
          bio = await bioRegister(email);
        } catch {
          note = 'Face ID / Touch ID not enabled – you can retry in Settings.';
        }
      }

      const salt = b64(rnd(16));
      const hash = await hashPin(p1, salt);

      const previousAuth = auth;
      auth = { email, salt, hash };

      if (bio) auth.bio = bio;

      if (!saveAuth()) {
        auth = previousAuth;
        return;
      }

      if (note) toast(note);
      unlock();
    } catch (error) {
      m.textContent = error.message || 'Could not create secure PIN protection. Please try again.';
    }
  });

  /* ---------- lock ---------- */

  let pinBuf = '';
  let busy = false;
  let cdTimer;

  function showLock() {
    pinBuf = '';
    updateDots();
    $('#lkMsg').textContent = '';
    $('#lkEmail').textContent = auth.email;
    $('#bioBtn').hidden = !auth.bio;
    setPinMode(!auth.bio);
    show('lock');
    checkLockout();
  }

  function setPinMode(on) {
    $('#pinArea').hidden = !on;
    $('#bioBtn').hidden = !auth.bio || on;
    $('#modeBtn').hidden = !auth.bio;
    $('#modeBtn').textContent = on ? 'Use Touch ID / Face ID' : 'Use PIN';
  }

  function updateDots() {
    [...$('#dots').children].forEach((d, i) => {
      d.classList.toggle('f', i < pinBuf.length);
    });
  }

  function checkLockout() {
    clearInterval(cdTimer);

    const tick = () => {
      const left = Math.ceil((prefs.lockUntil - Date.now()) / 1000);

      if (left > 0) {
        $('#lkMsg').textContent = `Too many attempts. Try again in ${left}s`;
        return true;
      }

      if ($('#lkMsg').textContent.startsWith('Too many')) {
        $('#lkMsg').textContent = '';
      }

      return false;
    };

    if (tick()) {
      cdTimer = setInterval(() => {
        if (!tick()) clearInterval(cdTimer);
      }, 1000);
    }
  }

  async function tryPin() {
    if (busy || prefs.lockUntil > Date.now()) {
      return checkLockout();
    }

    busy = true;

    const submittedPin = pinBuf;
    pinBuf = '';
    updateDots();

    try {
      const hash = await hashPin(submittedPin, auth.salt);

      if (hash === auth.hash) {
        prefs.fails = 0;
        prefs.lockUntil = 0;
        savePrefs();
        unlock();
      } else {
        prefs.fails++;

        if (prefs.fails % 5 === 0) {
          prefs.lockUntil = Date.now()
            + Math.min(30000 * Math.pow(2, prefs.fails / 5 - 1), 900000);
        }

        savePrefs();
        wiggle($('#dots'));

        if (prefs.lockUntil > Date.now()) {
          checkLockout();
        } else {
          $('#lkMsg').textContent = `Wrong PIN · ${5 - prefs.fails % 5} tries left`;
        }
      }
    } catch (error) {
      $('#lkMsg').textContent = error.message || 'PIN verification failed. Please reload and try again.';
    } finally {
      busy = false;
    }
  }

  function buildPad(el, keys) {
    el.innerHTML = keys.map(k => {
      return k === ''
        ? '<span></span>'
        : `<button data-k="${k}">${k === 'b' ? '⌫' : k}</button>`;
    }).join('');
  }

  buildPad($('#lkPad'), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', 'b']);

  $('#lkPad').addEventListener('click', e => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (!k || busy) return;

    if (k === 'b') {
      pinBuf = pinBuf.slice(0, -1);
    } else if (pinBuf.length < 4) {
      pinBuf += k;
    }

    updateDots();

    if (pinBuf.length === 4) tryPin();
  });

  $('#bioBtn').addEventListener('click', async () => {
    $('#lkMsg').textContent = '';

    try {
      await bioAuth();
      prefs.fails = 0;
      prefs.lockUntil = 0;
      savePrefs();
      unlock();
    } catch (err) {
      $('#lkMsg').textContent = 'Biometric unlock failed – use your PIN instead.';
      setPinMode(true);
    }
  });

  $('#modeBtn').addEventListener('click', () => {
    setPinMode($('#pinArea').hidden);
    $('#lkMsg').textContent = '';
    checkLockout();
  });

  $('#forgot').addEventListener('click', async () => {
    const v = await ask(
      'Reset the app?',
      'The PIN cannot be recovered. Resetting erases ALL data on this device. If you have a backup file you can import it afterwards.',
      [
        { label: 'Erase everything & reset', v: 1, cls: 'red' },
        CANCEL
      ]
    );

    if (v) wipe();
  });

  function wipe() {
    Object.values(K).forEach(k => localStorage.removeItem(k));
    location.reload();
  }

  function unlock() {
    unlocked = true;

    try {
      navigator.storage
      && navigator.storage.persist
      && navigator.storage.persist();
    } catch {}

    show('main');
    resetForm();
    showTab('add');
  }

  function lockApp() {
    if (!unlocked) return;

    unlocked = false;
    $('#sheet').classList.remove('on');
    $('#note').blur();
    showLock();
  }

  let hiddenAt = 0;

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }

    if (
      unlocked
      && hiddenAt
      && Date.now() > noLockUntil
      && prefs.autolock >= 0
      && Date.now() - hiddenAt >= prefs.autolock * 1000
    ) {
      lockApp();
    }

    hiddenAt = 0;
  });

  /* ---------- tabs ---------- */

  function showTab(t) {
    tab = t;

    ['add', 'hist', 'set'].forEach(n => {
      $('#v-' + n).classList.toggle('on', n === t);
    });

    document.querySelectorAll('.tabbar button').forEach(b => {
      b.classList.toggle('on', b.dataset.tab === t);
    });

    $('#views').scrollTop = 0;

    if (t === 'add') {
      renderForm();
    } else if (t === 'hist') {
      renderHist();
    } else {
      renderSet();
    }
  }

  document.querySelector('.tabbar').addEventListener('click', e => {
    const b = e.target.closest('[data-tab]');
    if (b) showTab(b.dataset.tab);
  });

  /* ---------- summaries ---------- */

  function sums() {
    const t = today();
    const m = t.slice(0, 7);

    let te = 0;
    let me = 0;
    let mi = 0;

    for (const x of items) {
      if (x.type === 'expense') {
        if (x.date === t) te += x.amount;
        if (x.date.startsWith(m)) me += x.amount;
      } else if (x.date.startsWith(m)) {
        mi += x.amount;
      }
    }

    return { te, me, mi };
  }

  function sumHTML(full) {
    const s = sums();
    const net = s.mi - s.me;

    if (!full) {
      return `<div class="sum">
        <div><small>Spent today</small><b>${money(s.te)}</b></div>
        <div><small>Spent this month</small><b>${money(s.me)}</b></div>
      </div>`;
    }

    const mn = new Date().toLocaleString('en-GB', { month: 'long' });

    return `<div class="card hero">
      <small>Spent today</small>
      <div class="big">${money(s.te)}</div>
      <div class="grid3">
        <div><small>${mn} spent</small><b>${money(s.me)}</b></div>
        <div><small>${mn} income</small><b class="g">${money(s.mi)}</b></div>
        <div><small>Net</small><b class="${net < 0 ? 'r' : 'g'}">${net < 0 ? '−' : ''}${money(Math.abs(net))}</b></div>
      </div>
    </div>`;
  }

  /* ---------- entry form ---------- */

  function buildForm() {
    $('#cats').innerHTML = CATS.map(([n, i]) => {
      return `<button class="chip" data-v="${n}">${i} ${n}</button>`;
    }).join('');

    $('#meths').innerHTML = METHODS.map(([n, i]) => {
      return `<button class="chip" data-v="${n}">${i} ${n}</button>`;
    }).join('');

    buildPad($('#pad'), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'b']);
  }

  function renderAmt() {
    const a = $('#amt');
    a.textContent = form.amt || '0';
    a.classList.toggle('empty', !form.amt);
    a.classList.toggle('income', form.type === 'income');
  }

  function renderForm() {
    $('#sumAdd').innerHTML = sumHTML(false);

    document.querySelectorAll('#typeSeg button').forEach(b => {
      b.classList.toggle('on', b.dataset.v === form.type);
    });

    document.querySelectorAll('#cats .chip').forEach(b => {
      b.classList.toggle('on', b.dataset.v === form.cat);
    });

    document.querySelectorAll('#meths .chip').forEach(b => {
      b.classList.toggle('on', b.dataset.v === form.method);
    });

    const ed = !!form.editId;

    $('#editBar').hidden = !ed;
    $('#delBtn').hidden = !ed;
    $('#saveBtn').textContent = ed
      ? 'Update'
      : (form.type === 'income' ? 'Save Income' : 'Save Expense');

    renderAmt();
  }

  function resetForm() {
    form.amt = '';
    form.editId = null;
    form.type = prefs.type;
    form.cat = prefs.cat;
    form.method = prefs.method;
    $('#note').value = '';
    $('#date').value = today();
  }

  function key(k) {
    let a = form.amt;

    if (k === 'b') {
      a = a.slice(0, -1);
    } else if (k === '.') {
      if (a.includes('.')) return;
      a = (a || '0') + '.';
    } else {
      if (a === '0') a = '';

      const [i, d] = a.split('.');

      if (d !== undefined ? d.length >= 2 : i.length >= 8) return;
      a += k;
    }

    form.amt = a;
    renderAmt();
  }

  $('#pad').addEventListener('click', e => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (k) key(k);
  });

  $('#typeSeg').addEventListener('click', e => {
    const v = e.target.closest('[data-v]')?.dataset.v;
    if (v) {
      form.type = v;
      renderForm();
    }
  });

  $('#cats').addEventListener('click', e => {
    const v = e.target.closest('[data-v]')?.dataset.v;
    if (v) {
      form.cat = v;
      renderForm();
    }
  });

  $('#meths').addEventListener('click', e => {
    const v = e.target.closest('[data-v]')?.dataset.v;
    if (v) {
      form.method = v;
      renderForm();
    }
  });

  $('#note').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.target.blur();
      saveTx();
    }
  });

  $('#saveBtn').addEventListener('click', saveTx);

  function saveTx() {
    const a = Math.round(parseFloat(form.amt) * 100) / 100;

    if (!(a > 0)) {
      wiggle($('#amt'));
      return;
    }

    const note = $('#note').value.trim().slice(0, 60);
    const date = $('#date').value || today();

    const rec = {
      amount: a,
      type: form.type,
      cat: form.cat,
      method: form.method,
      note,
      date
    };

    const wasEdit = !!form.editId;

    if (wasEdit) {
      const x = items.find(i => i.id === form.editId);
      if (x) Object.assign(x, rec);
    } else {
      items.push({ id: uid(), ts: Date.now(), ...rec });
    }

    if (!persist()) return;

    prefs.cat = form.cat;
    prefs.method = form.method;
    prefs.type = form.type;
    savePrefs();

    toast(`${wasEdit ? 'Updated' : 'Saved'} ${money(a)} · ${form.cat}`);
    resetForm();

    if (wasEdit) {
      showTab('hist');
    } else {
      renderForm();
    }
  }

  $('#editCancel').addEventListener('click', () => {
    resetForm();
    renderForm();
  });

  $('#delBtn').addEventListener('click', async () => {
    const v = await ask(
      'Delete this transaction?',
      'This cannot be undone.',
      [{ label: 'Delete', v: 1, cls: 'red' }, CANCEL]
    );

    if (!v) return;

    items = items.filter(i => i.id !== form.editId);
    persist();
    toast('Deleted');
    resetForm();
    showTab('hist');
  });

  function startEdit(id) {
    const x = items.find(i => i.id === id);
    if (!x) return;

    form.editId = id;
    form.amt = String(x.amount);
    form.type = x.type;
    form.cat = x.cat;
    form.method = x.method;
    $('#note').value = x.note || '';
    $('#date').value = x.date;

    showTab('add');
  }

  /* ---------- history ---------- */

  function dayLabel(s) {
    if (s === today()) return 'Today';

    const y = new Date();
    y.setDate(y.getDate() - 1);

    if (s === dstr(y)) return 'Yesterday';

    return parseD(s).toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    });
  }

  function renderHist() {
    let h = sumHTML(true);

    if (!items.length) {
      $('#v-hist').innerHTML = h
        + '<div class="empty-s">No transactions yet.<br>Add your first one from the Add tab.</div>';
      return;
    }

    const list = [...items].sort((a, b) => {
      return b.date.localeCompare(a.date) || b.ts - a.ts;
    });

    const shown = list.slice(0, histLimit);

    let cur = null;
    let buf = '';
    let dayExp = 0;

    const flush = () => {
      if (cur !== null) {
        h += `<div class="dh">
          <span>${esc(dayLabel(cur))}</span>
          <span>${dayExp ? '−' + money(dayExp) : ''}</span>
        </div>
        <div class="list">${buf}</div>`;
      }
    };

    for (const x of shown) {
      if (x.date !== cur) {
        flush();
        cur = x.date;
        buf = '';
        dayExp = 0;
      }

      if (x.type === 'expense') dayExp += x.amount;

      buf += `<button class="tx" data-id="${esc(x.id)}">
        <span class="ic">${CAT_IC[x.cat] || '✨'}</span>
        <span class="mid">
          <b>${esc(x.note || x.cat)}</b>
          <small>${esc(x.cat)} · ${esc(x.method)}</small>
        </span>
        <span class="a ${x.type}">${x.type === 'income' ? '+' : '−'}${money(x.amount)}</span>
      </button>`;
    }

    flush();

    if (list.length > histLimit) {
      h += `<button class="link" id="more" style="width:100%;margin-top:8px">Show more (${list.length - histLimit} older)</button>`;
    }

    $('#v-hist').innerHTML = h;
  }

  $('#v-hist').addEventListener('click', e => {
    const t = e.target.closest('.tx');

    if (t) return startEdit(t.dataset.id);

    if (e.target.id === 'more') {
      histLimit += 150;
      renderHist();
    }
  });

  /* ---------- settings ---------- */

  function renderSet() {
    const lastB = prefs.lastBackup
      ? new Date(prefs.lastBackup).toLocaleString('en-GB', {
          dateStyle: 'medium',
          timeStyle: 'short'
        })
      : 'never';

    const bioRow = auth.bio
      ? '<button class="lnk red" data-act="bioOff">Turn off</button>'
      : bioAvail
        ? '<button class="lnk" data-act="bioOn">Enable</button>'
        : '<span class="mut">Needs HTTPS + supported device</span>';

    const al = [
      [0, 'Immediately'],
      [30, 'After 30 sec'],
      [300, 'After 5 min'],
      [-1, 'Never']
    ];

    $('#v-set').innerHTML = `
      <h2>Settings</h2>
      <div class="gt">Account &amp; lock</div>
      <div class="group">
        <label class="row">
          <span>Email</span>
          <input id="setEmail" type="email" value="${esc(auth.email)}" autocapitalize="off">
        </label>
        <div class="row">
          <span>Touch ID / Face ID</span>
          ${bioRow}
        </div>
        <label class="row">
          <span>Auto-lock</span>
          <select id="setLock">
            ${al.map(([v, l]) => `<option value="${v}" ${prefs.autolock === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </label>
        <details>
          <summary>Change PIN</summary>
          <div class="pinf">
            <input id="oldPin" type="password" inputmode="numeric" maxlength="4" placeholder="Current">
            <input id="newPin" type="password" inputmode="numeric" maxlength="4" placeholder="New">
            <button data-act="chPin">Save</button>
          </div>
        </details>
      </div>
      <div class="gt">Backup &amp; restore</div>
      <div class="group">
        <button class="row lnk" data-act="expJson"><span>Export Backup (JSON)</span><span>⬆︎</span></button>
        <button class="row lnk" data-act="expCsv"><span>Export Backup (CSV)</span><span>⬆︎</span></button>
        <button class="row lnk" data-act="imp"><span>Import Backup</span><span>⬇︎</span></button>
        <div class="row"><span class="mut">Last backup</span><span class="mut">${esc(lastB)}</span></div>
      </div>
      <div class="gt">Device</div>
      <div class="group">
        <button class="row lnk" data-act="lock"><span>Lock now</span></button>
        <button class="row lnk red" data-act="erase"><span>Erase all data</span></button>
      </div>
      <div class="foot">
        ${items.length} transactions stored only on this device. Export to Files or Google Drive regularly – deleting the app or clearing Safari website data erases everything.<br><br>
        Tip: in Safari tap Share → <b>Add to Home Screen</b> to run full-screen.
      </div>`;
  }

  $('#v-set').addEventListener('change', e => {
    if (e.target.id === 'setEmail') {
      const v = e.target.value.trim();

      if (/^\S+@\S+\.\S+$/.test(v)) {
        auth.email = v;
        saveAuth();
        toast('Email updated');
      } else {
        e.target.value = auth.email;
        toast('Invalid email');
      }
    }

    if (e.target.id === 'setLock') {
      prefs.autolock = Number(e.target.value);
      savePrefs();
    }
  });

  $('#v-set').addEventListener('input', e => {
    if (e.target.type === 'password') {
      e.target.value = e.target.value.replace(/\D/g, '');
    }
  });

  $('#v-set').addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;

    if (act === 'expJson') return exportJSON();
    if (act === 'expCsv') return exportCSV();

    if (act === 'imp') {
      noLockUntil = Date.now() + 120000;
      return $('#fileIn').click();
    }

    if (act === 'lock') return lockApp();

    if (act === 'bioOn') {
      noLockUntil = Date.now() + 60000;

      try {
        auth.bio = await bioRegister(auth.email);
        saveAuth();
        toast('Biometric unlock enabled');
      } catch {
        toast('Could not enable biometrics');
      }

      return renderSet();
    }

    if (act === 'bioOff') {
      delete auth.bio;
      saveAuth();
      toast('Biometric unlock off');
      return renderSet();
    }

    if (act === 'chPin') {
      const o = $('#oldPin').value;
      const n = $('#newPin').value;

      if (!/^\d{4}$/.test(o)) {
        return toast('Enter your current 4-digit PIN');
      }

      if (!/^\d{4}$/.test(n)) {
        return toast('New PIN must be 4 digits');
      }

      try {
        const currentHash = await hashPin(o, auth.salt);

        if (currentHash !== auth.hash) {
          return toast('Current PIN is wrong');
        }

        const previousAuth = { ...auth };
        const salt = b64(rnd(16));
        const hash = await hashPin(n, salt);

        auth = { ...auth, salt, hash };

        if (!saveAuth()) {
          auth = previousAuth;
          return;
        }

        toast('PIN changed');
        return renderSet();
      } catch (error) {
        return toast(error.message || 'Could not update PIN. Please try again.');
      }
    }

    if (act === 'erase') {
      const v = await ask(
        'Erase all data?',
        'Every transaction, your PIN and settings will be deleted from this device. Export a backup first if you need one.',
        [{ label: 'Erase everything', v: 1, cls: 'red' }, CANCEL]
      );

      if (v) wipe();
    }
  });

  /* ---------- backup / restore ---------- */

  function markBackup() {
    prefs.lastBackup = Date.now();
    savePrefs();

    if (tab === 'set') renderSet();
  }

  function out(name, text, type) {
    noLockUntil = Date.now() + 120000;

    try {
      const content = name.endsWith('.csv')
        ? '\ufeff' + text
        : text;

      const blob = new Blob([content], { type });
      const url = URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';

      document.body.appendChild(a);
      a.click();
      a.remove();

      setTimeout(() => URL.revokeObjectURL(url), 4000);

      markBackup();
      toast('Backup export started');
    } catch (err) {
      console.error('Backup export failed:', err);
      toast('Could not export backup');
    }
  }

  function exportJSON() {
    out(
      `expense-backup-${today()}.json`,
      JSON.stringify({
        app: 'taka-tracker',
        version: 1,
        exportedAt: new Date().toISOString(),
        email: auth.email,
        expenses: items
      }, null, 2),
      'application/json'
    );
  }

  const csvCell = v => {
    v = String(v);

    return /[",\n\r]/.test(v)
      ? '"' + v.replace(/"/g, '""') + '"'
      : v;
  };

  function exportCSV() {
    const rows = [[
      'id',
      'date',
      'type',
      'amount',
      'category',
      'method',
      'note',
      'created'
    ]];

    [...items]
      .sort((a, b) => a.date.localeCompare(b.date) || a.ts - b.ts)
      .forEach(x => {
        rows.push([
          x.id,
          x.date,
          x.type,
          x.amount,
          x.cat,
          x.method,
          x.note,
          x.ts
        ]);
      });

    out(
      `expense-backup-${today()}.csv`,
      rows.map(r => r.map(csvCell).join(',')).join('\r\n'),
      'text/csv;charset=utf-8'
    );
  }

  function parseCSV(t) {
    t = t.replace(/^\ufeff/, '');

    const rows = [];
    let row = [];
    let f = '';
    let q = false;

    for (let i = 0; i < t.length; i++) {
      const c = t[i];

      if (q) {
        if (c === '"') {
          if (t[i + 1] === '"') {
            f += '"';
            i++;
          } else {
            q = false;
          }
        } else {
          f += c;
        }
      } else if (c === '"') {
        q = true;
      } else if (c === ',') {
        row.push(f);
        f = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && t[i + 1] === '\n') i++;
        row.push(f);
        f = '';
        rows.push(row);
        row = [];
      } else {
        f += c;
      }
    }

    if (f || row.length) {
      row.push(f);
      rows.push(row);
    }

    const h = rows.shift().map(x => x.trim().toLowerCase());

    return rows
      .filter(r => r.some(x => x.trim()))
      .map(r => Object.fromEntries(h.map((k, i) => [k, r[i]])));
  }

  function normalize(r) {
    if (!r || typeof r !== 'object') return null;

    const amount = Math.round(
      parseFloat(String(r.amount).replace(/,/g, '')) * 100
    ) / 100;

    const date = String(r.date || '').slice(0, 10);

    if (!(amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return null;
    }

    const nm = v => String(v ?? '').trim().toLowerCase();

    return {
      id: String(r.id || uid()).slice(0, 40),
      ts: Number(r.ts ?? r.created) || Date.parse(date) || Date.now(),
      date,
      amount,
      type: nm(r.type) === 'income' ? 'income' : 'expense',
      cat: (CATS.find(c => c[0].toLowerCase() === nm(r.cat ?? r.category)) || ['Other'])[0],
      method: (METHODS.find(m => m[0].toLowerCase() === nm(r.method)) || ['Cash'])[0],
      note: String(r.note || '').slice(0, 60)
    };
  }

  $('#fileIn').addEventListener('change', async e => {
    const file = e.target.files[0];
    e.target.value = '';

    if (!file) return;

    let recs;

    try {
      const text = await file.text();

      if (/\.csv$/i.test(file.name) || !/^\s*[\[{]/.test(text)) {
        recs = parseCSV(text);
      } else {
        const j = JSON.parse(text);
        recs = Array.isArray(j) ? j : j.expenses;
      }

      if (!Array.isArray(recs)) throw 0;
    } catch {
      return toast('Not a valid backup file');
    }

    const clean = recs.map(normalize).filter(Boolean);

    if (!clean.length) return toast('No valid transactions found');

    const c = await ask(
      `Import ${clean.length} transactions`,
      'Merge adds them to your current data (existing IDs are skipped). Replace erases current transactions first.',
      [
        { label: 'Merge', v: 'merge' },
        { label: 'Replace all transactions', v: 'replace', cls: 'red' },
        CANCEL
      ]
    );

    if (!c) return;

    if (c === 'replace') {
      items = clean;
    } else {
      const ids = new Set(items.map(i => i.id));
      const add = clean.filter(x => !ids.has(x.id));
      items = items.concat(add);
    }

    persist();
    toast('Import complete');
    renderSet();
  });

  /* ---------- PWA bits ---------- */

  function setupPWA() {
    const icon = s => {
      const c = document.createElement('canvas');
      c.width = c.height = s;

      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, s, s);

      g.addColorStop(0, '#4facfe');
      g.addColorStop(1, '#0a5cff');

      x.fillStyle = g;
      x.fillRect(0, 0, s, s);

      x.fillStyle = '#fff';
      x.font = `700 ${s * .62}px -apple-system,Helvetica,sans-serif`;
      x.textAlign = 'center';
      x.textBaseline = 'middle';
      x.fillText('৳', s / 2, s * .54);

      return c.toDataURL('image/png');
    };

    const t = document.createElement('link');
    t.rel = 'apple-touch-icon';
    t.href = icon(180);
    document.head.appendChild(t);

    try {
      const mf = {
        name: 'Expense Tracker',
        short_name: 'Expense',
        display: 'standalone',
        background_color: '#f2f2f7',
        theme_color: '#0a84ff',
        start_url: location.href.split('#')[0],
        icons: [
          { src: icon(192), sizes: '192x192', type: 'image/png' },
          { src: icon(512), sizes: '512x512', type: 'image/png' }
        ]
      };

      const l = document.createElement('link');
      l.rel = 'manifest';
      l.href = URL.createObjectURL(new Blob([
        JSON.stringify(mf)
      ], { type: 'application/manifest+json' }));

      document.head.appendChild(l);
    } catch {}

    if (
      'serviceWorker' in navigator
      && /^https?:$/.test(location.protocol)
    ) {
      navigator.serviceWorker
        .register('sw.js')
        .catch(() => {});
    }
  }

  /* ---------- boot ---------- */

  (async function boot() {
    setupPWA();
    buildForm();

    bioAvail = await bioSupported();
    $('#suBioRow').hidden = !bioAvail;

    if (bioAvail) $('#suBio').checked = true;

    const legacyAccount = (
      auth
      && typeof auth.hash === 'string'
      && /^f\d{1,10}$/.test(auth.hash)
    );

    if (legacyAccount) {
      const previousEmail = auth.email || '';

      localStorage.removeItem(K.auth);
      auth = null;

      $('#suEmail').value = previousEmail;
      $('#suMsg').textContent =
        'Security update: please create a new PIN. Your transactions and settings are preserved.';
    }

    if (!auth || !auth.hash) {
      show('setup');
    } else {
      showLock();
    }
  })();
})();
