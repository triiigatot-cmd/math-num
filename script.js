import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-app.js';
import {
  collection, connectFirestoreEmulator, doc, getDoc, getDocs, initializeFirestore, limit, onSnapshot,
  orderBy, persistentLocalCache, persistentMultipleTabManager, query,
  serverTimestamp, setDoc, where, writeBatch
} from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-firestore.js';
import {
  browserLocalPersistence, connectAuthEmulator, initializeAuth, onAuthStateChanged,
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
  updateProfile, sendPasswordResetEmail
} from 'https://www.gstatic.com/firebasejs/12.0.0/firebase-auth.js';

/* ---------- Navigasi ---------- */
const navBtns = [...document.querySelectorAll('#mainNav button')];
// Status guru ditentukan oleh dokumen teachers/{uid} di Firestore.
// Pendaftaran guru membuat dokumen tersebut melalui Firebase setelah autentikasi berhasil.
let isTeacherFlag = false;
let teacherStatusPromise = null;
const currentIsTeacher = () => isTeacherFlag;
let teacherCheckFailed = false;
let teacherCheck = { uid: null, promise: null };
// Status guru = dokumen teachers/{uid} (sesuai Firestore Rules).
// Panggilan bersamaan untuk UID yang sama memakai satu pengecekan yang sama (tanpa race).
function refreshTeacherStatus(user) {
  if (!user) { isTeacherFlag = false; return Promise.resolve(false); }
  if (teacherCheck.uid === user.uid && teacherCheck.promise) return teacherCheck.promise;
  const p = (async () => {
    let result = false;
    if (db) {
      try {
        const snap = await getDoc(doc(db, 'teachers', user.uid));
        result = snap.exists() && snap.data()?.active !== false;
      } catch (e) { console.warn('Gagal memeriksa status guru:', e?.code || e); result = null; } // null = gagal cek (jaringan)
    }
    teacherCheckFailed = result === null;
    if (auth?.currentUser?.uid === user.uid) isTeacherFlag = result === true;
    return result;
  })();
  teacherCheck = { uid: user.uid, promise: p };
  p.finally(() => { if (teacherCheck.promise === p) teacherCheck.promise = null; });
  return p;
}
let teacherAuthorized = false;
let pendingStudentSection = null;

function goto(sec) {
  if ((sec === 'gim' || sec === 'tes') && !(studentIdentity && studentIdentity.name)) {
    pendingStudentSection = sec;
    openStudentLogin();
    return;
  }
  if (sec === 'dashboard') {
    if (!auth?.currentUser) {
      pendingStudentSection = sec; // setelah login, otomatis lanjut ke dashboard
      openStudentLogin('Login dengan akun guru untuk membuka Dashboard Guru.');
      return;
    }
    if (teacherStatusPromise) { // status guru masih diperiksa -> tunggu, lalu coba lagi
      teacherStatusPromise.then(() => goto('dashboard'));
      return;
    }
    if (!currentIsTeacher()) {
      alert('Akun ini belum terdaftar sebagai guru.\n\nUID akun Anda:\n' + auth.currentUser.uid +
            '\n\nKirim UID ini ke admin agar ditambahkan di koleksi "teachers", atau keluar lalu login dengan akun guru.');
      return;
    }
    teacherAuthorized = true;
  }
  if (sec !== 'dashboard') {
    teacherAuthorized = false;
    cleanupDashboardListeners(); // Putus listener jika guru meninggalkan dashboard
  }
  document.querySelectorAll('section').forEach(s => s.classList.remove('active'));
  document.getElementById(sec).classList.add('active');
  navBtns.forEach(b => b.classList.toggle('active', b.dataset.sec === sec));
  window.scrollTo({ top: 0, behavior: 'smooth' });
  
  if (sec === 'dashboard') {
    if (dashLiveMode) registerSmartDashboardListeners();
    else fetchDashboardOnce();
    renderDashboard();
  }
}
navBtns.forEach(b => b.dataset.sec && b.addEventListener('click', () => goto(b.dataset.sec)));
document.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => goto(b.dataset.goto)));

/* ---------- Firebase (Firestore) ---------- */
const firebaseConfig = {
  apiKey: "AIzaSyDOwm9lWi-uawFNyFY_WQWgK1GfexKDMFY",
  authDomain: "match-num.firebaseapp.com",
  projectId: "match-num",
  storageBucket: "match-num.firebasestorage.app",
  messagingSenderId: "223259986212",
  appId: "1:223259986212:web:a8ba8689c54692cd81cbb1",
  measurementId: "G-R39EHXG2S3"
};
const isLocalHost = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
const useLocalFirebaseEmulators = isLocalHost && new URLSearchParams(location.search).get('env') === 'test';
let db = null, auth = null, app = null, analytics = null, fbReady = false;

try {
  app = initializeApp(useLocalFirebaseEmulators
    ? { ...firebaseConfig, projectId: 'demo-match-num' }
    : firebaseConfig);
  db = initializeFirestore(app, {
    experimentalAutoDetectLongPolling: true, // PERBAIKAN: tidak memaksa long polling untuk semua pengguna
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  });
  auth = initializeAuth(app, { persistence: browserLocalPersistence });
  if (useLocalFirebaseEmulators) {
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
    connectAuthEmulator(auth, 'http://127.0.0.1:9099');
  }
  fbReady = true;
} catch (e) { console.error('Firebase gagal diinisialisasi.', e); }


function setSyncStatus(state, customMsg = '') {
  const el = document.getElementById('syncStatus');
  if (!el) return;
  if (state === 'ok') { el.style.color = '#8AC542'; el.title = customMsg || 'Tersambung ke Firebase - data realtime aktif'; }
  else if (state === 'warn') { el.style.color = '#F2A93B'; el.title = customMsg || 'Antrean lokal aktif - menunggu sinkronisasi'; }
  else if (state === 'error') { el.style.color = '#E76F51'; el.title = customMsg || 'Gagal tersambung ke Firebase'; }
  else { el.style.color = '#cfd2ea'; el.title = 'Menyambungkan ke Firebase...'; }
}

// PERBAIKAN T2: banner kecil agar siswa/guru tahu kondisi sinkronisasi (sebelumnya hanya tooltip titik kecil)
function showSyncNotice(msg) {
  let el = document.getElementById('syncNotice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'syncNotice';
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));max-width:520px;margin:0 auto;z-index:40;background:#FFF3E0;color:#B45309;border:1px solid #F2A93B;border-radius:10px;padding:10px 14px;font:600 .85rem Inter,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.15)';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.hidden = false;
}
function hideSyncNotice() {
  const el = document.getElementById('syncNotice');
  if (el) el.hidden = true;
}

/* ---------- Identitas siswa ---------- */
let studentIdentity = null;
const studentLoginOverlay = document.getElementById('studentLoginOverlay');
const studentLoginForm = document.getElementById('studentLoginForm');
let studentAuthMode = 'login';
let teacherStudentMode = false;
let pendingDisplayName = null; // nama yang sedang didaftarkan (agar tidak sempat tampil sebagai email)
let registrationCooldownTimer = null;
let registrationCooldownUntil = 0;
let registrationCooldownMessage = '';

function updateStudentNav() {
  const loggedIn = Boolean(studentIdentity && studentIdentity.name);
  document.getElementById('activeStudentName').textContent = loggedIn
    ? `${currentIsTeacher() && !teacherStudentMode ? 'Guru' : 'Siswa'}: ${studentIdentity.name}`
    : 'Belum login';
  document.getElementById('studentLoginButton').hidden = loggedIn;
  document.getElementById('studentRegisterButton').hidden = loggedIn;
  document.getElementById('teacherLoginButton').hidden = loggedIn;
  const teacherStudentModeButton = document.getElementById('teacherStudentModeButton');
  teacherStudentModeButton.hidden = !loggedIn || !currentIsTeacher();
  teacherStudentModeButton.textContent = teacherStudentMode ? 'Kembali ke Mode Guru' : 'Gunakan sebagai Siswa';
  document.getElementById('studentLogoutButton').hidden = !loggedIn;
}

function setStudentAuthMode(mode) {
  studentAuthMode = mode;
  const registering = mode === 'register';
  document.getElementById('studentLoginTitle').textContent =
    mode === 'login-teacher' ? 'Login Guru' : registering ? 'Daftar Akun Siswa' : 'Login Siswa';
  document.getElementById('studentLoginDescription').textContent =
    mode === 'login-teacher'
      ? 'Masuk sebagai guru. Belum punya akun? Daftar dulu lewat "Daftar Siswa", lalu minta admin mengaktifkan peran guru.'
      : registering
        ? 'Buat akun baru untuk mulai belajar. Gunakan email yang aktif.'
        : 'Masuk dengan akun Email/Password Firebase.';
  document.getElementById('studentNameField').hidden = !registering;
  document.getElementById('studentDisplayName').required = registering;
  document.getElementById('studentConfirmPasswordField').hidden = !registering;
  document.getElementById('studentConfirmPassword').required = registering;
  document.getElementById('studentCredential').autocomplete = registering ? 'new-password' : 'current-password';
  document.getElementById('studentSubmitButton').textContent = registering ? 'Buat Akun' : 'Masuk';
  document.getElementById('toggleStudentAuthMode').textContent = registering ? 'Sudah punya akun? Login' : 'Belum punya akun? Daftar';
  document.getElementById('toggleStudentAuthMode').hidden = mode === 'login-teacher';
  const fp = document.getElementById('forgotPassword'); if (fp) fp.hidden = registering;
  document.getElementById('studentLoginError').style.color = '';
  document.getElementById('studentLoginError').textContent = '';
  updateStudentSubmitButton();
}

function updateStudentSubmitButton() {
  const button = document.getElementById('studentSubmitButton');
  const remaining = Math.ceil((registrationCooldownUntil - Date.now()) / 1000);
  if (studentAuthMode === 'register' && remaining > 0) {
    button.disabled = true;
    button.textContent = `Tunggu ${remaining} dtk`;
    document.getElementById('studentLoginError').textContent =
      `${registrationCooldownMessage} Tunggu sekitar ${remaining} detik sebelum mencoba kembali.`;
  } else {
    button.disabled = false;
    button.textContent = studentAuthMode === 'register' ? 'Buat Akun' : 'Masuk';
  }
}

function startRegistrationCooldown() {
  const errorEl = document.getElementById('studentLoginError');
  registrationCooldownMessage = 'Firebase membatasi pendaftaran sementara karena terlalu banyak permintaan.';
  registrationCooldownUntil = Date.now() + Math.round(rand(45000, 75000));
  clearInterval(registrationCooldownTimer);
  const tick = () => {
    if (Date.now() >= registrationCooldownUntil) {
      const message = registrationCooldownMessage;
      clearInterval(registrationCooldownTimer);
      registrationCooldownTimer = null;
      registrationCooldownUntil = 0;
      if (studentAuthMode === 'register' && studentLoginOverlay.classList.contains('show')) {
        errorEl.textContent = `${message} Kamu dapat mencoba kembali.`;
      }
      registrationCooldownMessage = '';
      updateStudentSubmitButton();
      return;
    }
    updateStudentSubmitButton();
  };
  tick();
  registrationCooldownTimer = setInterval(tick, 1000);
}

function openStudentLogin(message) {
  setStudentAuthMode('login');
  if (typeof message === 'string') document.getElementById('studentLoginDescription').textContent = message;
  studentLoginOverlay.classList.add('show');
  document.getElementById('studentEmail').focus();
}
function openStudentRegistration() { setStudentAuthMode('register'); studentLoginOverlay.classList.add('show'); document.getElementById('studentDisplayName').focus(); }
function openTeacherLogin() { setStudentAuthMode('login-teacher'); studentLoginOverlay.classList.add('show'); document.getElementById('studentEmail').focus(); }
function closeStudentLogin() { studentLoginOverlay.classList.remove('show'); studentLoginForm.reset(); setStudentAuthMode('login'); }

document.getElementById('studentLoginButton').addEventListener('click', openStudentLogin);
document.getElementById('studentRegisterButton').addEventListener('click', openStudentRegistration);
document.getElementById('teacherLoginButton').addEventListener('click', openTeacherLogin);
const cancelLogin = () => { pendingStudentSection = null; closeStudentLogin(); };
document.getElementById('cancelStudentLogin').addEventListener('click', cancelLogin);
document.addEventListener('keydown', e => {
  // Focus trap: Tab berputar di dalam dialog login selama dialog terbuka
  if (e.key === 'Tab' && studentLoginOverlay.classList.contains('show')) {
    const f = [...studentLoginOverlay.querySelectorAll('input, button')].filter(el => !el.closest('[hidden]') && !el.hidden && !el.disabled);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !studentLoginOverlay.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !studentLoginOverlay.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
    return;
  }
  if (e.key !== 'Escape') return;
  if (studentLoginOverlay.classList.contains('show')) cancelLogin();
  else if (document.getElementById('roundOverlay')?.classList.contains('show')) document.getElementById('roundAgain')?.click();
  else closeScaffold();
});
document.getElementById('toggleStudentAuthMode').addEventListener('click', () => {
  if (studentAuthMode === 'login') setStudentAuthMode('register');
  else if (studentAuthMode === 'register') setStudentAuthMode('login');
});
const forgotBtn = document.getElementById('forgotPassword');
if (forgotBtn) forgotBtn.addEventListener('click', async () => {
  const email = document.getElementById('studentEmail').value.trim();
  const errorEl = document.getElementById('studentLoginError');
  errorEl.style.color = '';
  if (!email) { errorEl.textContent = 'Isi email dulu, lalu klik "Lupa kata sandi?".'; return; }
  if (!auth) { errorEl.textContent = 'Firebase Authentication belum siap.'; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    errorEl.style.color = 'var(--teal)';
    errorEl.textContent = 'Jika email terdaftar, tautan reset kata sandi sudah dikirim.';
  } catch (e) { errorEl.textContent = 'Gagal mengirim email reset. Periksa email dan koneksi internet.'; }
});
document.getElementById('teacherStudentModeButton').addEventListener('click', () => {
  teacherStudentMode = !teacherStudentMode;
  updateStudentNav();
  goto(teacherStudentMode ? 'gim' : 'dashboard');
});
document.getElementById('studentLogoutButton').addEventListener('click', async () => {
  if (!auth) return;
  try { try { await Promise.race([flushLocalOutbox(), sleep(4000)]); } catch (e) {} await signOut(auth); goto('beranda'); } catch (e) { alert('Gagal keluar. Silakan coba lagi.'); }
});

studentLoginForm.addEventListener('submit', async event => {
  event.preventDefault();
  const email = document.getElementById('studentEmail').value.trim();
  const credential = document.getElementById('studentCredential').value;
  const name = document.getElementById('studentDisplayName').value.trim();
  const errorEl = document.getElementById('studentLoginError');
  if (!email || !credential) { errorEl.textContent = 'Email dan kata sandi wajib diisi.'; return; }
  if (!auth) { errorEl.textContent = 'Firebase Authentication belum siap.'; return; }
  const submittedAuthMode = studentAuthMode;
  const isRegistration = submittedAuthMode === 'register';
  if (isRegistration) {
    const confirmation = document.getElementById('studentConfirmPassword').value;
    if (!name) { errorEl.textContent = 'Nama lengkap wajib diisi.'; return; }
    if (credential.length < 6) { errorEl.textContent = 'Kata sandi minimal 6 karakter.'; return; }
    if (credential !== confirmation) { errorEl.textContent = 'Konfirmasi kata sandi tidak cocok.'; return; }
  }
  errorEl.textContent = '';
  try {
    if (studentAuthMode === 'register') {
      pendingDisplayName = name;
      try {
        const { user } = await createUserWithEmailAndPassword(auth, email, credential);
        await updateProfile(user, { displayName: name });
        studentIdentity = { name, uid: user.uid };
      } finally { pendingDisplayName = null; }
      updateStudentNav();
    } else {
      const { user } = await signInWithEmailAndPassword(auth, email, credential);
      if (studentAuthMode === 'login-teacher') {
        pendingStudentSection = null; // dashboard dibuka langsung di bawah
        const isTeacher = await refreshTeacherStatus(user);
        if (isTeacher === null) {
          await signOut(auth);
          errorEl.textContent = 'Tidak bisa memeriksa status guru karena koneksi bermasalah. Coba lagi.';
          return;
        }
        if (isTeacher === false) {
          const uid = user.uid;
          await signOut(auth);
          errorEl.textContent = 'Akun ini belum terdaftar sebagai guru. UID: ' + uid + ' — kirim ke admin.';
          return;
        }
        teacherStudentMode = false;
        updateStudentNav();
        closeStudentLogin();
        goto('dashboard');
        return;
      }
    }
    closeStudentLogin();
  } catch (e) {
    if (studentAuthMode !== submittedAuthMode) return;
    const messages = {
      'auth/email-already-in-use': 'Email ini sudah terdaftar. Silakan login.',
      'auth/invalid-email': 'Format email tidak valid.',
      'auth/weak-password': 'Kata sandi terlalu lemah.',
      'auth/invalid-credential': 'Email atau kata sandi salah.',
      'auth/too-many-requests': 'Batas percobaan/pendaftaran per IP tercapai. Coba lagi nanti.',
      'auth/network-request-failed': 'Tidak bisa terhubung ke server Firebase. Periksa internet, VPN, atau pemblokir iklan.'
    };
    errorEl.textContent = messages[e.code] || 'Autentikasi gagal. Periksa koneksi internet.';
    if (isRegistration && e.code === 'auth/too-many-requests') {
      startRegistrationCooldown();
    }

  }
});

if (auth) {
  onAuthStateChanged(auth, async user => {
    if (user) {
      studentIdentity = { name: user.displayName || pendingDisplayName || user.email || user.uid, uid: user.uid };
      updateStudentNav();
      if (readOutbox().length) scheduleFlush(rand(500, 2000)); // kirim antrean milik akun ini
      teacherStatusPromise = refreshTeacherStatus(user).finally(() => { teacherStatusPromise = null; });
      await teacherStatusPromise;
      updateStudentNav(); // perbarui label Guru/Siswa
      if (pendingStudentSection) {
        const dest = pendingStudentSection;
        pendingStudentSection = null;
        goto(dest);
      }
    } else {
      studentIdentity = null;
      isTeacherFlag = false;
      teacherStudentMode = false;
      updateStudentNav();
      teacherAuthorized = false;
      // Setelah pengguna keluar, tampilkan Beranda dari halaman mana pun
      goto('beranda');
    }
  });
} else {
  updateStudentNav();
}
async function recheckTeacherIfNeeded() {
  const user = auth?.currentUser;
  if (!user || isTeacherFlag || !teacherCheckFailed) return; // hanya jika pengecekan sebelumnya gagal
  if ((await refreshTeacherStatus(user)) === true) updateStudentNav();
}
window.addEventListener('online', recheckTeacherIfNeeded);
document.addEventListener('visibilitychange', () => { if (!document.hidden) recheckTeacherIfNeeded(); });
function getStudentName() { return studentIdentity?.name || 'Anonim'; }

/* ---------- MODUL RESILIENSI LONJAKAN: BATCH WRITE, BACKOFF, JITTER & OUTBOX ---------- */
const FIRESTORE_COLLECTIONS = Object.freeze({
  gameStats: 'gameStats',
  quizResults: 'quizResults',
  miskonLog: 'miskonLog'
});
let gameStats = [], miskonLog = [], quizResults = [];

// --- Konfigurasi ---
const OUTBOX_KEY = 'mn_outbox';
const OUTBOX_MAX = 500;            // batas antrean lokal; data TERTUA dibuang bila melebihi
const BATCH_SIZE = 100;            // jumlah dokumen per writeBatch (maks Firestore: 500)
const BATCH_WINDOW_MS = [2000, 6000]; // jendela kumpul + jitter sebelum kirim
const SESSION_SAVE_MIN_MS = 12000;
const SESSION_SAVE_MIN_SWAPS = 5;
const DEGRADED_SESSION_MIN_MS = 45000;
const DEGRADED_SESSION_MIN_SWAPS = 12;
const MISKON_COOLDOWN_MS = 25000;
const BATCH_GAP_MS = [200, 600];   // jeda acak antar-batch saat antrean besar
const RECONNECT_JITTER_MS = 5000;  // jitter maksimum saat internet kembali
const COMMIT_TIMEOUT_MS = 15000;   // batas tunggu satu commit
const CIRCUIT_BASE_MS = 15000;     // circuit breaker: 15 dtk -> 30 -> 60 -> 120 -> 240 -> maks 300
const CIRCUIT_MAX_MS = 300000;
const QUOTA_STRIKES = 3;            // PERBAIKAN T2: setelah 3 kegagalan 'resource-exhausted' berturut-turut, anggap kuota harian habis
const QUOTA_WAIT_MS = 15 * 60000;  // lalu cek ulang tiap ~15 menit (bukan tiap 5 menit)
const RETRYABLE_CODES = new Set(['resource-exhausted', 'unavailable', 'deadline-exceeded', 'aborted', 'internal', 'cancelled']);

let circuitOpenUntil = 0;
let breakerFailures = 0;
let quotaStrikes = 0;
let lastSessionSaveAt = 0;
let lastMiskonAt = 0;
let lastMiskonUid = null;
let degradedMode = false;
let flushing = false;
let flushTimer = null;
let outboxRev = 0; // versi tiap item antrean: mencegah snapshot baru ikut terhapus oleh commit lama

const rand = (min, max) => min + Math.random() * (max - min);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const newId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);
const isCircuitOpen = () => Date.now() < circuitOpenUntil;
const isRetryable = e => RETRYABLE_CODES.has(e?.code);

function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error('Commit timeout'), { code: 'deadline-exceeded' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// --- Outbox (localStorage + cadangan memori) ---
// PERBAIKAN: bila localStorage diblokir/penuh, antrean tetap disimpan di memori
// sehingga data terkirim selama tab terbuka (sebelumnya hilang diam-diam).
let memOutbox = null;
function readOutbox() {
  if (memOutbox) return memOutbox;
  try {
    const list = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

function writeOutbox(list) {
  try { localStorage.setItem(OUTBOX_KEY, JSON.stringify(list)); memOutbox = null; }
  catch (e) { memOutbox = list; }
}

// PERBAIKAN: docId opsional -> gameStats memakai sessionId sebagai id dokumen (satu dokumen per sesi)
function enqueueOutbox(collectionName, payload, docId) {
  const outbox = readOutbox().filter(it => !(docId && it.id === docId)); // simpan hanya snapshot terbaru
  // id dibuat di sisi klien -> pengiriman ulang bersifat idempoten (tidak menggandakan data)
  outbox.push({ id: docId || newId(), collectionName, payload, queuedAt: Date.now(), tries: 0, notBefore: 0, rev: ++outboxRev });
  let dropped = 0;
  while (outbox.length > OUTBOX_MAX) { outbox.shift(); dropped++; }
  if (dropped) {
    console.warn(`Outbox penuh (${OUTBOX_MAX}): ${dropped} data tertua dibuang.`);
    showSyncNotice('Antrean data di perangkat ini penuh; sebagian data lama tidak dapat disimpan. Sambungkan internet agar data terkirim.');
  }
  writeOutbox(outbox);
  return outbox.length;
}

// --- Circuit breaker dengan exponential backoff + jitter ---
function openCircuit(code) {
  breakerFailures += 1;
  quotaStrikes = code === 'resource-exhausted' ? quotaStrikes + 1 : 0;
  degradedMode = true;
  const quotaLikely = quotaStrikes >= QUOTA_STRIKES;
  const wait = quotaLikely ? QUOTA_WAIT_MS : Math.min(CIRCUIT_MAX_MS, CIRCUIT_BASE_MS * 2 ** (breakerFailures - 1));
  const total = wait + Math.random() * wait * 0.2;
  circuitOpenUntil = Date.now() + total;
  const pending = readOutbox().length;
  if (quotaLikely) {
    setSyncStatus('error', `Kuota harian server kemungkinan habis - ${pending} data aman di perangkat, dicoba lagi otomatis`);
    showSyncNotice('Server sedang penuh (kuota harian kemungkinan habis). Data kamu aman di perangkat ini dan akan terkirim otomatis nanti. Kamu tetap bisa bermain.');
  } else {
    setSyncStatus('warn', `Server sibuk - mencoba lagi dalam ${Math.round(total / 1000)} detik (${pending} data di antrean lokal)`);
  }
  scheduleFlush(total + 250);
}

function closeCircuit() {
  breakerFailures = 0;
  quotaStrikes = 0;
  degradedMode = false;
  hideSyncNotice();
  circuitOpenUntil = 0;
}

// --- Penjadwal pengiriman (satu timer saja, semua data ikut satu batch) ---
let flushAt = 0;
function scheduleFlush(delayMs) {
  const at = Date.now() + delayMs;
  if (flushTimer) { if (at >= flushAt) return; clearTimeout(flushTimer); } // jadwal lebih cepat menggantikan
  flushAt = at;
  flushTimer = setTimeout(() => { flushTimer = null; flushLocalOutbox(); }, delayMs);
}

// --- Kirim satu potongan antrean memakai writeBatch ---
async function commitChunk(chunk) {
  const sent = new Map(); // id -> rev yang benar-benar terkirim
  const deferred = new Map(); // permission-denied sementara: id -> waktu percobaan berikutnya
  let permissionDeniedDropped = false;
  const payloadOf = it => ({ ...it.payload, createdAt: serverTimestamp() });
  try {
    const batch = writeBatch(db);
    chunk.forEach(it => batch.set(doc(db, it.collectionName, it.id), payloadOf(it)));
    await withTimeout(batch.commit(), COMMIT_TIMEOUT_MS);
    chunk.forEach(it => sent.set(it.id, it.rev));
    return { sent, deferred, permissionDeniedDropped, failed: false };
  } catch (e) {
    if (isRetryable(e)) return { sent, deferred, permissionDeniedDropped, failed: true, code: e?.code };
    // Error permanen (mis. ditolak rules / dokumen sudah ada): kirim satu per satu
    // agar satu data bermasalah tidak menahan seluruh antrean.
    console.warn('Batch ditolak, mencoba satu per satu:', e?.code || e);
    for (const it of chunk) {
      try {
        await withTimeout(setDoc(doc(db, it.collectionName, it.id), payloadOf(it)), COMMIT_TIMEOUT_MS);
        sent.set(it.id, it.rev);
      } catch (e2) {
        if (isRetryable(e2)) return { sent, deferred, permissionDeniedDropped, failed: true, code: e2?.code };
        if (e2?.code === 'permission-denied') {
          const tries = (Number.isInteger(it.tries) ? it.tries : 0) + 1;
          if (tries > 3) {
            console.error('Data dibuang setelah beberapa kali ditolak Firestore:', e2?.code || e2, it);
            permissionDeniedDropped = true;
            sent.set(it.id, it.rev);
          } else {
            deferred.set(it.id, {
              rev: it.rev,
              tries,
              notBefore: Date.now() + Math.round(rand(6000, 8000))
            });
          }
          continue;
        }
        console.error('Data dibuang karena ditolak Firestore:', e2?.code || e2, it);
        showSyncNotice('Sebagian data ditolak server dan tidak tersimpan. Coba keluar lalu login ulang; jika berulang, beri tahu guru.');
        sent.set(it.id, it.rev); // keluarkan dari antrean agar tidak menyumbat
      }
    }
    return { sent, deferred, permissionDeniedDropped, failed: false };
  }
}

async function flushLocalOutbox() {
  if (flushing || !fbReady || !navigator.onLine) return;
  if (isCircuitOpen()) { scheduleFlush(circuitOpenUntil - Date.now() + rand(250, 1250)); return; }
  if (!readOutbox().length) return;

  flushing = true;
  try {
    try { await auth?.authStateReady?.(); } catch (e) {}
    const uid = auth?.currentUser?.uid;
    if (!uid) return; // belum login: data tetap aman di antrean
    writeOutbox(readOutbox().filter(it => it.payload?.studentUid)); // buang data lama tanpa pemilik
    let first = true;
    let waitingForRetry = false;
    while (true) {
      const outbox = readOutbox();
      const mine = outbox.filter(it => it.payload?.studentUid === uid); // data akun lain menunggu pemiliknya login
      if (!mine.length) break;

      const now = Date.now();
      const ready = mine.filter(it => !Number.isFinite(Number(it.notBefore)) || Number(it.notBefore) <= now);
      if (!ready.length) {
        const nextReadyAt = Math.min(...mine.map(it => Number.isFinite(Number(it.notBefore)) ? Number(it.notBefore) : now));
        scheduleFlush(Math.max(0, nextReadyAt - now) + rand(0, 250));
        waitingForRetry = true;
        setSyncStatus('warn', 'Sebagian data menunggu jeda percobaan ulang yang aman');
        break;
      }

      if (!first) await sleep(rand(...BATCH_GAP_MS)); // haluskan pengiriman antrean besar
      first = false;

      // Data lama (format sebelum batch) belum punya id -> beri id sekarang
      let migrated = false;
      outbox.forEach(it => { if (!it.id) { it.id = newId(); migrated = true; } });
      // Item gameStats lama di antrean (id = sessionId) tidak lolos rules baru -> pindahkan ke slot melingkar
      const ringRe = GAME_SLOT_ID_RE(uid);
      outbox.forEach(it => {
        if (it.collectionName === 'gameStats' && it.payload?.studentUid === uid && !ringRe.test(it.id)) {
          it.id = `${uid}_${nextGameSlot(uid)}`; migrated = true;
        }
      });
      if (migrated) writeOutbox(outbox);

      const { sent, deferred, permissionDeniedDropped, failed, code } = await commitChunk(ready.slice(0, BATCH_SIZE));
      // Hapus hanya yang terkirim (data baru yang masuk saat menunggu tetap aman)
      // Hapus hanya versi yang terkirim; snapshot lebih baru dengan id sama (rev berbeda) tetap di antrean
      if (sent.size || deferred.size) {
        writeOutbox(readOutbox().filter(it => {
          if (sent.get(it.id) === it.rev) return false;
          const retry = deferred.get(it.id);
          if (retry && retry.rev === it.rev) {
            it.tries = retry.tries;
            it.notBefore = retry.notBefore;
          }
          return true;
        }));
      }
      if (failed) {
        openCircuit(code);
        if (permissionDeniedDropped) {
          showSyncNotice('Sebagian data tetap ditolak server setelah beberapa percobaan dan tidak tersimpan. Periksa koneksi atau hubungi guru.');
        }
        return;
      }
      closeCircuit();
      if (permissionDeniedDropped) {
        showSyncNotice('Sebagian data tetap ditolak server setelah beberapa percobaan dan tidak tersimpan. Periksa koneksi atau hubungi guru.');
      }
    }
    if (!waitingForRetry) setSyncStatus('ok');
  } finally {
    flushing = false;
  }
}

// Internet kembali: kirim dengan jitter agar seluruh klien tidak menyerbu bersamaan
window.addEventListener('online', () => scheduleFlush(rand(0, RECONNECT_JITTER_MS)));
window.addEventListener('offline', () => setSyncStatus('warn', 'Offline - data disimpan di antrean lokal'));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && readOutbox().length) scheduleFlush(rand(0, 3000));
});
// Kirim sisa antrean dari sesi sebelumnya
if (readOutbox().length) scheduleFlush(rand(2000, 7000));

// Dipanggil dari gim/kuis: data masuk antrean (aman di localStorage), lalu dikirim sebagai batch
// PERBAIKAN: parameter docId opsional (gameStats = uid_slot, quizResults = uid_mode, miskonLog = uid_slot)
function pushToFirestore(collectionName, data, docId, urgent = false) {
  if (currentIsTeacher() && !teacherStudentMode) return; // data guru tidak mencemari statistik siswa
  const payload = { ...data, studentName: getStudentName(), studentUid: auth?.currentUser?.uid || null };
  const pending = enqueueOutbox(collectionName, payload, docId);
  if (!fbReady || !navigator.onLine || isCircuitOpen()) {
    setSyncStatus('warn', `${pending} data tersimpan di antrean lokal`);
  }
  scheduleFlush(urgent ? rand(100, 600) : rand(...BATCH_WINDOW_MS));
}

/* ---------- SMART AUTO-UNSUBSCRIBE (LISTENER KHUSUS DASHBOARD GURU) ---------- */
let activeDashboardUnsubscribes = [];
// Batas awal membaca maksimal 320 dokumen; satu muat ulang dapat memakai bagian berarti
// dari kuota gratis 50.000 baca/hari, jadi muat lebih banyak tetap atas tindakan guru.
let dashLimitGame = 60;
let dashLimitQuiz = 200;
let dashLimitMiskon = 60;
const DASH_STEP = 40;
let dashLiveMode = true;
let lastRenderFingerprint = '';
let dashFetchInFlight = false;
const dashCounts = { gameStats: 0, quizResults: 0, miskonLog: 0 };
let renderTimer = null;
let dashQuotaExhausted = false;   // PERBAIKAN T2
let dashLoadError = '';
let dashRetryTimer = null;
const DASH_QUOTA_RETRY_MS = 15 * 60000;
function scheduleRender() { // gabungkan banjir snapshot menjadi maksimal 1 render per detik
  if (renderTimer) return;
  renderTimer = setTimeout(() => { renderTimer = null; renderDashboard(); }, 1000);
}

function timestampValue(value) {
  if (value && typeof value.toMillis === 'function') return value.toMillis();
  if (value instanceof Date) return value.getTime();
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function dashboardQueryConfigs() {
  return [
    { col: FIRESTORE_COLLECTIONS.gameStats, target: 'gameStats', max: dashLimitGame },
    { col: FIRESTORE_COLLECTIONS.quizResults, target: 'quizResults', max: dashLimitQuiz },
    { col: FIRESTORE_COLLECTIONS.miskonLog, target: 'miskonLog', max: dashLimitMiskon }
  ];
}

function updateDashboardRefreshButton() {
  const note = document.getElementById('dashSyncNote');
  if (!note) return;
  let toggle = document.getElementById('dashLiveToggle');
  if (!toggle) {
    toggle = document.createElement('button');
    toggle.id = 'dashLiveToggle';
    toggle.type = 'button';
    toggle.className = 'btn btn-outline';
    toggle.style.cssText = 'margin-left:8px;padding:4px 10px;font-size:.75rem;background:#fff;color:var(--navy);border-color:var(--navy)';
    toggle.addEventListener('click', () => setDashboardLiveMode(!dashLiveMode));
    note.after(toggle);
  }
  toggle.textContent = dashLiveMode ? 'Mode: Live' : 'Mode: Manual';

  let button = document.getElementById('dashRefreshButton');
  if (!button) {
    button = document.createElement('button');
    button.id = 'dashRefreshButton';
    button.type = 'button';
    button.className = 'btn btn-outline';
    button.style.cssText = 'margin-left:8px;padding:4px 10px;font-size:.75rem;background:#fff;color:var(--navy);border-color:var(--navy)';
    button.addEventListener('click', fetchDashboardOnce);
    toggle.after(button);
  }
  button.hidden = dashLiveMode;
  button.disabled = dashFetchInFlight;
  button.textContent = dashFetchInFlight ? 'Memuat...' : 'Refresh';
}

async function fetchDashboardOnce() {
  if (dashLiveMode || dashFetchInFlight || !fbReady || !currentIsTeacher()) return;
  dashFetchInFlight = true;
  updateDashboardRefreshButton();
  renderLimitNote();
  try {
    const configs = dashboardQueryConfigs();
    const snapshots = await Promise.all(configs.map(({ col, max }) =>
      getDocs(query(collection(db, col), orderBy('ts', 'desc'), limit(max)))
    ));
    snapshots.forEach((snap, i) => {
      const { target } = configs[i];
      const records = snap.docs.map(d => ({ ...d.data(), id: d.id }));
      dashCounts[target] = snap.size;
      if (target === 'gameStats') {
        gameStats = records.sort((a, b) => timestampValue(b.createdAt ?? b.ts) - timestampValue(a.createdAt ?? a.ts));
      } else if (target === 'quizResults') {
        quizResults = records;
      } else {
        miskonLog = records;
      }
    });
    dashQuotaExhausted = false;
    dashLoadError = '';
    setSyncStatus('ok');
  } catch (e) {
    console.error('Dashboard fetch gagal:', e);
    dashQuotaExhausted = e?.code === 'resource-exhausted';
    dashLoadError = dashQuotaExhausted ? '' : 'Gagal memuat data dashboard. Tekan Refresh untuk mencoba lagi.';
    setSyncStatus('error', dashQuotaExhausted ? 'Kuota baca harian Firebase habis' : e?.code || 'Gagal memuat dashboard');
  } finally {
    dashFetchInFlight = false;
    renderDashboard();
  }
}

function registerSmartDashboardListeners() {
  if (!dashLiveMode || !fbReady || !currentIsTeacher() || activeDashboardUnsubscribes.length > 0) return;
  setSyncStatus('connecting');

  dashboardQueryConfigs().forEach(({ col, max, target }) => {
    const q = query(collection(db, col), orderBy('ts', 'desc'), limit(max));
    const unsub = onSnapshot(q, snap => {
      const records = snap.docs.map(d => ({ ...d.data(), id: d.id }));
      dashCounts[target] = snap.size;
      if (target === 'gameStats') {
        gameStats = records.sort((a, b) => timestampValue(b.createdAt ?? b.ts) - timestampValue(a.createdAt ?? a.ts));
      } else if (target === 'quizResults') {
        quizResults = records;
      } else if (target === 'miskonLog') {
        miskonLog = records;
      }
      dashQuotaExhausted = false;
      dashLoadError = '';
      setSyncStatus('ok');
      if (document.getElementById('dashboard')?.classList.contains('active')) scheduleRender();
    }, err => {
      console.error(`Snapshot error (${col}):`, err);
      const quota = err.code === 'resource-exhausted';
      setSyncStatus('error', err.code === 'permission-denied'
        ? 'Akses ditolak - akun ini belum terdaftar di koleksi teachers'
        : quota ? 'Kuota baca harian Firebase habis' : '');
      cleanupDashboardListeners(); // PERBAIKAN: kosongkan daftar agar listener bisa dipasang ulang
      dashLoadError = quota ? '' : 'Gagal memuat data dashboard. Coba buka ulang dashboard.';
      if (quota) {
        // PERBAIKAN T2: pertahankan data terakhir di layar, beri tahu guru, dan coba lagi otomatis tiap 15 menit
        dashQuotaExhausted = true;
        scheduleRender();
        if (!dashRetryTimer) {
          dashRetryTimer = setTimeout(() => {
            dashRetryTimer = null;
            if (document.getElementById('dashboard')?.classList.contains('active') && teacherAuthorized) registerSmartDashboardListeners();
          }, DASH_QUOTA_RETRY_MS);
        }
      }
    });
    activeDashboardUnsubscribes.push(unsub);
  });
}

function cleanupDashboardListeners() {
  activeDashboardUnsubscribes.forEach(unsub => { if (typeof unsub === 'function') unsub(); });
  activeDashboardUnsubscribes = [];
  clearTimeout(dashRetryTimer); dashRetryTimer = null; // batalkan percobaan ulang bila guru meninggalkan dashboard
}

// Otomatis hentikan listener saat guru pindah tab/minimize browser untuk menghemat kuota baca
// PERBAIKAN T2: masa tenggang 3 menit. Berpindah tab sebentar tidak lagi memutus listener,
// sehingga tidak ada pembacaan ulang berulang (hemat kuota baca).
const HIDDEN_GRACE_MS = 3 * 60000;
let hiddenTimer = null;
document.addEventListener('visibilitychange', () => {
  const isDashActive = document.getElementById('dashboard')?.classList.contains('active');
  if (document.hidden) {
    clearTimeout(hiddenTimer);
    hiddenTimer = setTimeout(() => { hiddenTimer = null; cleanupDashboardListeners(); }, HIDDEN_GRACE_MS);
  } else {
    clearTimeout(hiddenTimer); hiddenTimer = null;
    if (isDashActive && teacherAuthorized && dashLiveMode) registerSmartDashboardListeners(); // tidak melakukan apa-apa bila listener masih aktif
  }
});

/* ---------- Modul Materi: cek miskonsepsi ---------- */
// PERBAIKAN: semua koma diganti titik, dan input seperti "1/2/3" ditolak (NaN)
function toNum(s) {
  s = s.trim().replace(/,/g, '.');
  if (s.endsWith('%')) return parseFloat(s) / 100;
  if (s.includes('/')) {
    const p = s.split('/');
    if (p.length !== 2) return NaN;
    const [a, b] = p.map(Number);
    return a / b;
  }
  return parseFloat(s);
}
function checkMiskon() {
  const a = document.getElementById('mk1').value, b = document.getElementById('mk2').value;
  const na = toNum(a), nb = toNum(b);
  const box = document.getElementById('miskonResult');
  if (!isFinite(na) || !isFinite(nb)) { box.style.color = 'var(--coral)'; box.textContent = 'Format belum dikenali — coba tulis seperti 0.5, 1/2, atau 50%.'; return; }
  let msg = Math.abs(na - nb) < 1e-9
    ? `Setara! ${a} = ${b} = ${na}.`
    : `${na > nb ? a : b} lebih besar dari ${na > nb ? b : a} (${na} vs ${nb}). Ingat: angka yang terlihat "lebih besar" secara tampilan tidak selalu bernilai lebih besar — itulah jebakan Whole Number Bias.`;
  box.style.color = 'var(--teal)';
  box.textContent = msg;
}

/* ---------- Arena Gim MATCH-NUM ---------- */
const GROUPS = [
  { id: 'A', frac: '1/2', dec: '0,5', pct: '50%', val: 0.5 },
  { id: 'B', frac: '1/4', dec: '0,25', pct: '25%', val: 0.25 },
  { id: 'C', frac: '3/4', dec: '0,75', pct: '75%', val: 0.75 },
  { id: 'D', frac: '1/5', dec: '0,2', pct: '20%', val: 0.2 },
  { id: 'E', frac: '2/5', dec: '0,4', pct: '40%', val: 0.4 },
  { id: 'F', frac: '4/5', dec: '0,8', pct: '80%', val: 0.8 },
  { id: 'G', frac: '1/10', dec: '0,1', pct: '10%', val: 0.1 },
];
function makeDistinctPalette(n) {
  const colors = [], sats = [72, 60, 84], lits = [54, 44, 62];
  for (let i = 0; i < n; i++) {
    colors.push(`hsl(${Math.round((360 / n) * i)} ${sats[i % 3]}% ${lits[Math.floor(i / 3) % 3]}%)`);
  }
  return colors;
}
const TILE_COLORS = makeDistinctPalette(21);
const FORM_ORDER = ['frac', 'dec', 'pct'];
function colorFor(groupId, form) {
  return TILE_COLORS[GROUPS.findIndex(g => g.id === groupId) * 3 + FORM_ORDER.indexOf(form)];
}
const LEVELS = { Dasar: { n: 4, size: 6 }, Menengah: { n: 6, size: 7 }, Mahir: { n: 7, size: 8 } };
let lastSavedSwaps = 0, mixedMatches = 0, sessionId = newId();
let sessionSlot = null, sessionSlotUid = null; // slot dokumen untuk sesi gim yang sedang berjalan
let sessionOwnerUid = null; // uid pemilik sessionId saat ini (akun lain tidak boleh memperbarui dokumen ini)
const ROUND_SWAPS = 30;     // satu ronde = 30 langkah (gim punya akhir)
let roundOver = false, nextLevel = 'Dasar';
let curLevel = 'Dasar', size = 6, board = [], selected = null, score = 0, swaps = 0, goodSwaps = 0, wrongStreak = 0;

function randTile(nGroups) {
  const g = GROUPS[Math.floor(Math.random() * nGroups)];
  const f = FORM_ORDER[Math.floor(Math.random() * 3)];
  return { group: g.id, form: f, label: g[f], color: colorFor(g.id, f) };
}
function setLevel(lvl) {
  if (swaps > 0 && swaps !== lastSavedSwaps) recordSession(true);
  curLevel = lvl; size = LEVELS[lvl].size;
  document.querySelectorAll('#levelBtns button').forEach(b => b.classList.toggle('active', b.dataset.lvl === lvl));
  document.getElementById('adaptVal').textContent = lvl;
  initBoard();
}
document.querySelectorAll('#levelBtns button').forEach(b => b.addEventListener('click', () => setLevel(b.dataset.lvl)));

function initBoard() {
  score = 0; swaps = 0; goodSwaps = 0; wrongStreak = 0; lastSavedSwaps = 0; mixedMatches = 0; sessionId = newId(); sessionSlot = null;
  lastSessionSaveAt = 0;
  sessionOwnerUid = auth?.currentUser?.uid || null;
  roundOver = false;
  ensurePlayableBoard();
  updateStats(); renderBoard();
}
function hasPossibleMove() {
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    const i = idx(r, c);
    if (c < size - 1) {
      const j = idx(r, c + 1);
      [board[i], board[j]] = [board[j], board[i]];
      const m = findMatches();
      [board[i], board[j]] = [board[j], board[i]];
      if (m.size > 0) return true;
    }
    if (r < size - 1) {
      const j = idx(r + 1, c);
      [board[i], board[j]] = [board[j], board[i]];
      const m = findMatches();
      [board[i], board[j]] = [board[j], board[i]];
      if (m.size > 0) return true;
    }
  }
  return false;
}
function ensurePlayableBoard() {
  const n = LEVELS[curLevel].n;
  const fresh = () => { // papan acak tanpa match yang sudah terbentuk
    board = Array.from({ length: size * size }, () => randTile(n));
    let m = findMatches(), g = 0;
    while (m.size > 0 && g++ < 300) { m.forEach(mi => board[mi] = randTile(n)); m = findMatches(); }
  };
  let guard = 0;
  do { fresh(); guard++; } while ((findMatches().size > 0 || !hasPossibleMove()) && guard < 300);
  if (findMatches().size > 0 || !hasPossibleMove()) {
    const mk = (g, f) => ({ group: g, form: f, label: GROUPS.find(x => x.id === g)[f], color: colorFor(g, f) });
    board = Array.from({ length: size * size }, (_, i) => {
      const r = Math.floor(i / size), c = i % size;
      return mk((r + c) % 2 === 0 ? 'A' : 'B', FORM_ORDER[(r * size + c) % FORM_ORDER.length]);
    });
    // Papan tanpa match awal; tukar ubin baris 1 kolom 2 dengan baris 2 kolom 2.
    board[idx(0, 0)] = mk('A', 'frac'); board[idx(0, 1)] = mk('B', 'dec');
    board[idx(0, 2)] = mk('A', 'dec'); board[idx(1, 1)] = mk('A', 'pct');
    board[idx(1, 0)] = mk('C', 'dec'); board[idx(1, 2)] = mk('C', 'pct');
  }
}
// PERBAIKAN: ubin dapat difokus dan dioperasikan dengan keyboard (Enter/Spasi) + label untuk pembaca layar
let kbFocus = null;
function renderBoard() {
  const el = document.getElementById('board');
  el.style.gridTemplateColumns = `repeat(${size},1fr)`;
  el.innerHTML = '';
  board.forEach((t, i) => {
    const d = document.createElement('div');
    d.className = 'tile' + (selected === i ? ' selected' : '');
    d.style.background = t.color;
    d.textContent = t.label;
    d.tabIndex = 0;
    d.setAttribute('role', 'button');
    d.setAttribute('aria-label', 'Ubin ' + t.label + (selected === i ? ', terpilih' : ''));
    d.addEventListener('click', () => onTileClick(i));
    d.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); kbFocus = i; onTileClick(i); }
    });
    el.appendChild(d);
  });
  if (kbFocus !== null) { el.children[kbFocus]?.focus(); kbFocus = null; }
}
function idx(r, c) { return r * size + c; }
function onTileClick(i) {
  if (roundOver) return; // ronde selesai: papan dikunci sampai pemain menekan "Main lagi"
  if (selected === null || selected === i) { selected = selected === i ? null : i; renderBoard(); return; }
  const r1 = Math.floor(selected / size), c1 = selected % size, r2 = Math.floor(i / size), c2 = i % size;
  if ((Math.abs(r1 - r2) + Math.abs(c1 - c2)) !== 1) { selected = i; renderBoard(); return; }
  const movedGroup = board[selected].group;
  [board[selected], board[i]] = [board[i], board[selected]];
  const matches = findMatches();
  swaps++;
  if (matches.size > 0) {
    const mixed = isMixedMatch(matches); // dihitung sebelum ubin dihapus
    const mg = GROUPS.find(g => g.id === board[[...matches][0]].group);
    showMatchNote(`${mg.frac} = ${mg.dec} = ${mg.pct}` + (mixed ? ' · bonus ×2 (beda bentuk)' : ''));
    if (mixed) mixedMatches++;
    goodSwaps++; wrongStreak = 0; score += matches.size * (mixed ? 20 : 10);
    clearMatchesWithGravity(matches);
    resolveCascades();
    if (!hasPossibleMove()) { ensurePlayableBoard(); showRefreshNotice(); }
  } else {
    [board[selected], board[i]] = [board[i], board[selected]];
    wrongStreak++;
    if (wrongStreak >= 3) { showScaffold(movedGroup); wrongStreak = 0; logMiskon(movedGroup); }
  }
  selected = null;
  updateStats(); renderBoard(); maybeAdapt();
}
// Tiga ubin atau lebih berurutan dengan nilai yang sama membentuk match.
function findMatches() {
  const m = new Set();
  const scanLine = at => {
    let s0 = 0;
    for (let k = 1; k <= size; k++) {
      if (k === size || board[at(k)].group !== board[at(s0)].group) {
        if (k - s0 >= 3) for (let j = s0; j < k; j++) m.add(at(j));
        s0 = k;
      }
    }
  };
  for (let a = 0; a < size; a++) { scanLine(k => idx(a, k)); scanLine(k => idx(k, a)); }
  return m;
}
// Match campuran = satu kelompok nilai muncul dalam >=2 bentuk berbeda (pecahan/desimal/persen).
function isMixedMatch(matches) {
  const forms = new Map();
  matches.forEach(i => {
    const t = board[i];
    if (!forms.has(t.group)) forms.set(t.group, new Set());
    forms.get(t.group).add(t.form);
  });
  return [...forms.values()].some(f => f.size >= 2);
}
function clearMatchesWithGravity(matches) {
  if (!matches || !matches.size) return;
  const n = LEVELS[curLevel].n;
  for (let c = 0; c < size; c++) {
    const kept = [];
    for (let r = 0; r < size; r++) if (!matches.has(idx(r, c))) kept.push(board[idx(r, c)]);
    const gap = size - kept.length;
    for (let r = 0; r < gap; r++) board[idx(r, c)] = randTile(n);
    kept.forEach((t, k) => { board[idx(gap + k, c)] = t; });
  }
}
function resolveCascades() {
  let m = findMatches(), guard = 0;
  while (m.size > 0 && guard < 50) {
    score += m.size * 5;
    clearMatchesWithGravity(m);
    m = findMatches(); guard++;
  }
}
function updateStats() {
  document.getElementById('scoreVal').textContent = score;
  document.getElementById('accVal').textContent = swaps ? Math.round(goodSwaps / swaps * 100) + '%' : '—';
  let mv = document.getElementById('movesVal');
  if (!mv) { // tampilan "Sisa Langkah" dibuat lewat JS (index.html tidak perlu diubah)
    const box = document.createElement('div');
    box.className = 'stat';
    box.innerHTML = 'Sisa Langkah<br><b id="movesVal"></b>';
    document.getElementById('adaptVal').closest('.stat').after(box);
    mv = document.getElementById('movesVal');
  }
  mv.textContent = Math.max(0, ROUND_SWAPS - swaps);
}
// Simpan progres final ronde; adaptasi diterapkan pada ronde berikutnya.
function maybeAdapt() {
  if (swaps >= ROUND_SWAPS) { endRound(); return; }
}
function endRound() {
  roundOver = true;
  recordSession(true); // simpan skor akhir ronde (kirim cepat)
  const acc = swaps ? goodSwaps / swaps : 0;
  const order = ['Dasar', 'Menengah', 'Mahir'];
  let i = order.indexOf(curLevel);
  if (acc > 0.7 && i < 2) i++;
  else if (acc < 0.35 && i > 0) i--;
  nextLevel = order[i]; // adaptasi dihitung dari seluruh ronde, diterapkan pada ronde berikutnya
  showRoundEnd();
}
function showRoundEnd() {
  let ov = document.getElementById('roundOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'roundOverlay';
    ov.className = 'scaffold-overlay';
    ov.innerHTML = '<div class="scaffold-card"><h3 style="color:var(--teal)">Ronde selesai! 🎉</h3><p id="roundSummary" style="line-height:1.6"></p><button class="btn btn-primary" id="roundAgain">Main lagi</button></div>';
    document.body.appendChild(ov);
    document.getElementById('roundAgain').addEventListener('click', () => { ov.classList.remove('show'); setLevel(nextLevel); });
  }
  const acc = swaps ? Math.round(goodSwaps / swaps * 100) : 0;
  document.getElementById('roundSummary').textContent =
    `Skor ${score} · akurasi ${acc}% dalam ${swaps} langkah. ` +
    (nextLevel !== curLevel ? `Level berikutnya: ${nextLevel}.` : `Level tetap ${curLevel}.`);
  ov.classList.add('show');
}
// PERBAIKAN: satu dokumen per sesi (id dokumen = sessionId) -> kirim ulang aman, dokumen tidak menggandakan
function recordSession(urgent = false) {
  // PERBAIKAN: bila akun berganti tanpa refresh, mulai dokumen sesi baru (id baru) untuk akun ini
  const uidNow = auth?.currentUser?.uid || null;
  if (sessionOwnerUid !== uidNow) {
    sessionId = newId(); sessionOwnerUid = uidNow; sessionSlot = null; sessionSlotUid = null;
    lastSavedSwaps = 0; lastSessionSaveAt = 0;
  }
  const now = Date.now();
  const minSaveMs = degradedMode ? DEGRADED_SESSION_MIN_MS : SESSION_SAVE_MIN_MS;
  const minSaveSwaps = degradedMode ? DEGRADED_SESSION_MIN_SWAPS : SESSION_SAVE_MIN_SWAPS;
  if (!urgent && lastSessionSaveAt > 0 &&
      now - lastSessionSaveAt < minSaveMs &&
      swaps - lastSavedSwaps < minSaveSwaps) return false;
  // Satu sesi = satu slot tetap selama sesi berjalan; sesi baru mengambil slot berikutnya (melingkar).
  if (uidNow && (sessionSlot === null || sessionSlotUid !== uidNow)) { sessionSlot = nextGameSlot(uidNow); sessionSlotUid = uidNow; }
  const docId = uidNow ? `${uidNow}_${sessionSlot}` : sessionId;
  lastSavedSwaps = swaps;
  lastSessionSaveAt = now;
  pushToFirestore(FIRESTORE_COLLECTIONS.gameStats, {
    level: curLevel, score,
    accuracy: swaps ? Math.round(goodSwaps / swaps * 100) : 0,
    swaps, mixedMatches, sessionId, ts: Date.now()
  }, docId, urgent);
  return true;
}
// Log miskonsepsi memakai slot melingkar: id = uid_0 ... uid_199 -> satu siswa maksimal 200 dokumen
const MISKON_SLOTS = 200;
const memMiskonSeq = {};
function nextMiskonSlot(uid) {
  let n;
  try { n = parseInt(localStorage.getItem('mn_miskon_seq_' + uid), 10); } catch (e) { n = NaN; }
  if (!Number.isInteger(n) || n < 0) n = memMiskonSeq[uid] ?? 0;
  const slot = n % MISKON_SLOTS;
  memMiskonSeq[uid] = (slot + 1) % MISKON_SLOTS;
  try { localStorage.setItem('mn_miskon_seq_' + uid, String(memMiskonSeq[uid])); } catch (e) {}
  return slot;
}
// gameStats memakai slot melingkar seperti miskonLog: id = uid_0 ... uid_49 -> satu siswa maksimal 50 dokumen sesi.
// (Sebelumnya id = sessionId bebas, sehingga satu akun bisa membuat dokumen tanpa batas dan menghabiskan kuota tulis.)
const GAME_SLOTS = 50;
const memGameSeq = {};
const GAME_SLOT_ID_RE = uid => new RegExp('^' + uid + '_([0-9]|[1-4][0-9])$');
function nextGameSlot(uid) {
  let n;
  try { n = parseInt(localStorage.getItem('mn_game_seq_' + uid), 10); } catch (e) { n = NaN; }
  if (!Number.isInteger(n) || n < 0) n = memGameSeq[uid] ?? 0;
  const slot = n % GAME_SLOTS;
  memGameSeq[uid] = (slot + 1) % GAME_SLOTS;
  try { localStorage.setItem('mn_game_seq_' + uid, String(memGameSeq[uid])); } catch (e) {}
  return slot;
}
function logMiskon(gid) {
  const uid = auth?.currentUser?.uid;
  if (!uid) return; // tanpa akun, rules menolak; jangan menumpuk di antrean
  if (currentIsTeacher() && !teacherStudentMode) return;
  if (degradedMode) return;
  const storageKey = 'mn_miskon_last_' + uid;
  if (lastMiskonUid !== uid) {
    lastMiskonUid = uid;
    lastMiskonAt = 0;
  }
  try {
    const storedTime = Number(localStorage.getItem(storageKey));
    if (Number.isFinite(storedTime)) lastMiskonAt = Math.max(lastMiskonAt, storedTime);
  } catch (e) {}
  const now = Date.now();
  if (now - lastMiskonAt < MISKON_COOLDOWN_MS) return;
  lastMiskonAt = now;
  try { localStorage.setItem(storageKey, String(now)); } catch (e) {}
  const g = GROUPS.find(x => x.id === gid);
  pushToFirestore(FIRESTORE_COLLECTIONS.miskonLog, {
    ts: Date.now(), source: 'game',
    type: g ? `Sulit menyetarakan ${g.frac} = ${g.dec} = ${g.pct}` : 'Kesulitan kesetaraan (Arena Gim)'
  }, `${uid}_${nextMiskonSlot(uid)}`);
}
function showScaffold(gid) {
  const eg = GROUPS.find(g => g.id === gid) || GROUPS[0];
  document.getElementById('scaffoldText').innerHTML = `Beberapa percobaanmu belum menemukan pasangan yang <b>setara nilainya</b>. Ingat: semua ubin harus memiliki nilai yang sama; bentuknya boleh sama atau berbeda. Contoh kelompok yang setara:`;
  document.getElementById('scaffoldVisual').innerHTML = `<div>${eg.frac}</div><div>${eg.dec}</div><div>${eg.pct}</div>`;
  document.getElementById('scaffoldOverlay').classList.add('show');
}
function closeScaffold() { document.getElementById('scaffoldOverlay').classList.remove('show'); }
function showMatchNote(t) {
  let el = document.getElementById('matchNote');
  if (!el) {
    el = document.createElement('div'); el.id = 'matchNote'; el.setAttribute('aria-live', 'polite');
    el.style.cssText = 'text-align:center;color:#8AC542;font-weight:700;margin-top:10px;min-height:1.2em';
    document.getElementById('board').after(el);
  }
  el.textContent = '✔ Setara: ' + t;
}
let refreshTimer = null;
function showRefreshNotice() {
  let el = document.getElementById('refreshNotice');
  if (!el) {
    el = document.createElement('div');
    el.id = 'refreshNotice';
    el.style.cssText = 'text-align:center;color:var(--amber);font-size:.82rem;margin-top:10px;font-weight:600;min-height:1.2em';
    document.querySelector('.game-wrap').appendChild(el);
  }
  el.textContent = 'Tidak ada pasangan setara lagi yang mungkin — ubin diperbarui otomatis.';
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { el.textContent = ''; }, 2500);
}
setLevel('Dasar');
window.addEventListener('pagehide', () => { if (swaps > 0 && swaps !== lastSavedSwaps) recordSession(true); });

/* ---------- Tes Diagnostik (Two-Tier) ---------- */
const QUESTIONS = [
  { q: 'Manakah yang lebih besar?', opts: ['0,25', '0,5'], correct: 1, misconception: 'Whole Number Bias pada desimal' },
  { q: '1/4 setara dengan persentase berapa?', opts: ['14%', '25%', '40%'], correct: 1, misconception: 'Kesalahan konversi pecahan-persen' },
  { q: 'Manakah yang senilai dengan 0,75?', opts: ['3/4', '7/5', '75/1000'], correct: 0, misconception: 'Kesalahan interpretasi desimal' },
  { q: 'Manakah yang lebih besar?', opts: ['1/5', '1/10'], correct: 0, misconception: 'Whole Number Bias pada pecahan (penyebut besar dikira nilai besar)' },
  { q: '40% setara dengan pecahan berikut, kecuali...', opts: ['2/5', '4/10', '4/100'], correct: 2, misconception: 'Kesalahan konversi persen-pecahan' },
];
let quizMode = null, quizAnswers = [], quizStart = 0, qIndex = 0;
function startQuiz(mode) { if (!studentIdentity) { pendingStudentSection = 'tes'; openStudentLogin(); return; } quizMode = mode; quizAnswers = []; qIndex = 0; document.getElementById('quizArea').innerHTML = ''; renderQuestion(); }
function renderQuestion() {
  quizStart = Date.now();
  const area = document.getElementById('quizArea');
  if (qIndex >= QUESTIONS.length) { finishQuiz(); return; }
  const qd = QUESTIONS[qIndex];
  const div = document.createElement('div');
  div.className = 'qcard';
  div.innerHTML = `<div class="qn">Soal ${qIndex + 1} dari ${QUESTIONS.length} — ${quizMode === 'pretest' ? 'Pretest' : 'Posttest'}</div>
    <div style="font-weight:600;margin-bottom:6px">${qd.q}</div><div class="optlist"></div>
    <div style="margin-top:14px;font-size:.85rem;color:#6b6f8a">Seberapa yakin kamu?</div>
    <div class="conf"><button data-c="Rendah">Kurang yakin</button><button data-c="Sedang">Cukup yakin</button><button data-c="Tinggi">Sangat yakin</button></div>
    <div style="margin-top:14px;text-align:right"><button class="btn btn-primary" id="nextQ" disabled>Lanjut</button></div>`;
  area.innerHTML = ''; area.appendChild(div);
  const optlist = div.querySelector('.optlist');
  let chosenOpt = null, chosenConf = null;
  const order = qd.opts.map((_, i) => i).sort(() => Math.random() - 0.5); // acak urutan opsi
  order.forEach(i => { const o = qd.opts[i];
    const b = document.createElement('button');
    b.className = 'opt'; b.textContent = o;
    b.addEventListener('click', () => { optlist.querySelectorAll('.opt').forEach(x => x.classList.remove('chosen')); b.classList.add('chosen'); chosenOpt = i; tryEnable(); });
    optlist.appendChild(b);
  });
  div.querySelectorAll('.conf button').forEach(cb => {
    cb.addEventListener('click', () => { div.querySelectorAll('.conf button').forEach(x => x.classList.remove('chosen')); cb.classList.add('chosen'); chosenConf = cb.dataset.c; tryEnable(); });
  });
  function tryEnable() { document.getElementById('nextQ').disabled = !(chosenOpt !== null && chosenConf); }
  document.getElementById('nextQ').addEventListener('click', () => {
    const timeSec = (Date.now() - quizStart) / 1000;
    const correct = chosenOpt === qd.correct;
    // PERBAIKAN (two-tier): miskonsepsi = jawaban salah + sangat yakin.
    // Salah + ragu = kurang pengetahuan; benar + ragu = tebakan benar.
    const category = correct
      ? (chosenConf === 'Rendah' ? 'Tebakan benar' : 'Paham')
      : (chosenConf === 'Tinggi' ? 'Miskonsepsi' : 'Kurang pengetahuan');
    quizAnswers.push({
      q: qIndex, correct, confidence: chosenConf, timeSec, category,
      misconception: (!correct && chosenConf === 'Tinggi') ? qd.misconception : null
    });
    qIndex++; renderQuestion();
  });
}
function finishQuiz() {
  const area = document.getElementById('quizArea');
  const correctCount = quizAnswers.filter(a => a.correct).length;
  const avgTime = (quizAnswers.reduce((s, a) => s + a.timeSec, 0) / quizAnswers.length).toFixed(1);
  const pct = Math.round(correctCount / QUESTIONS.length * 100);
  area.innerHTML = `<div class="result-banner ${pct >= 60 ? 'result-ok' : 'result-warn'}">Hasil ${quizMode === 'pretest' ? 'Pretest' : 'Posttest'}: ${correctCount}/${QUESTIONS.length} benar (${pct}%) — rata-rata waktu jawab ${avgTime} detik.</div>`;
  // id deterministik: satu dokumen per siswa per mode (pengulangan menimpa hasil terakhir)
  const quizUid = auth?.currentUser?.uid || studentIdentity?.uid;
  pushToFirestore(FIRESTORE_COLLECTIONS.quizResults, { mode: quizMode, score: pct, answers: quizAnswers, ts: Date.now() }, quizUid ? `${quizUid}_${quizMode}` : undefined, true);
}

/* ---------- Dashboard Guru ---------- */
let charts = {};
function studentKey(r) { return r.studentUid || ('name:' + (r.studentName || 'Anonim')); }
function populateStudentSel(map) { // DOM API (bukan innerHTML) -> aman dari XSS
  const sel = document.getElementById('studentSel');
  // bangun ulang hanya jika daftar siswa berubah (agar dropdown tidak menutup sendiri)
  const signature = [...map.entries()].map(([k, n]) => k + '\u0000' + n).sort().join('\u0001');
  if (sel.dataset.sig === signature) return;
  sel.dataset.sig = signature;
  const prev = sel.value;
  sel.replaceChildren(new Option('Semua siswa', '__all__'));
  [...map.entries()].sort((a, b) => a[1].localeCompare(b[1])).forEach(([k, n]) => sel.add(new Option(n, k)));
  sel.value = map.has(prev) ? prev : '__all__';
}
function dashboardDataFingerprint(filterName) {
  const project = records => records.map(r => [
    r.id, r.sessionId, r.studentUid, r.studentName, r.level, r.score, r.accuracy,
    r.swaps, r.mixedMatches, r.mode, r.answers, r.source, r.type,
    timestampValue(r.createdAt ?? r.ts)
  ]);
  return JSON.stringify([
    filterName,
    project(gameStats),
    project(quizResults),
    project(miskonLog)
  ]);
}
function renderDashboard() {
  const syncMessage = dashLoadError
    ? `(${dashLoadError})`
    : dashQuotaExhausted
      ? '(kuota baca harian Firebase habis - menampilkan data terakhir yang termuat; dicoba lagi otomatis tiap 15 menit)'
      : fbReady ? (dashLiveMode ? '(tersambung · menampilkan data terbaru)' : '(snapshot/manual · tekan Refresh untuk mengambil data terbaru)')
        : '(offline - cek firebaseConfig)';
  document.getElementById('dashSyncNote').textContent = !dashLiveMode && !syncMessage.includes('snapshot/manual')
    ? `(snapshot/manual) ${syncMessage}`
    : syncMessage;
  updateDashboardRefreshButton();
  const nameMap = new Map();
  [...gameStats, ...quizResults, ...miskonLog].forEach(r => nameMap.set(studentKey(r), r.studentName || 'Anonim'));
  populateStudentSel(nameMap);
  const filterName = document.getElementById('studentSel').value;
  renderLimitNote();
  const fingerprint = dashboardDataFingerprint(filterName);
  if (fingerprint === lastRenderFingerprint) return;
  lastRenderFingerprint = fingerprint;
  const byStudent = arr => filterName === '__all__' ? arr : arr.filter(x => studentKey(x) === filterName);
  // satu sesi gim = satu baris (snapshot terbaru per sessionId)
  const latestBySession = new Map();
  gameStats.forEach(g => { const k = g.sessionId || g.id; const o = latestBySession.get(k); if (!o || (g.swaps || 0) >= (o.swaps || 0)) latestBySession.set(k, g); });
  const gameStatsL = byStudent([...latestBySession.values()]).sort((a, b) => timestampValue(b.createdAt ?? b.ts) - timestampValue(a.createdAt ?? a.ts));
  const quizResultsF = byStudent(quizResults), miskonL = byStudent(miskonLog).filter(m => m.source === 'game');
  renderGameStatsTable(gameStatsL);
  const hasData = gameStatsL.length || quizResultsF.length || miskonL.length;
  document.getElementById('dashEmpty').style.display = hasData ? 'none' : 'block';
  document.getElementById('dashContent').style.display = hasData ? 'block' : 'none';
  if (!hasData) return;

  document.getElementById('kpiSessions').textContent = gameStatsL.length;
  document.getElementById('kpiGameScore').textContent = gameStatsL.length ? Math.round(gameStatsL.reduce((sum, g) => sum + (Number(g.score) || 0), 0) / gameStatsL.length) : 0;
  document.getElementById('kpiCompletion').textContent = (gameStatsL.length ? Math.round(gameStatsL.reduce((s, g) => s + (Number(g.accuracy) || 0), 0) / gameStatsL.length) : 0) + '%';
  const allTimes = quizResultsF.flatMap(r => (r.answers || []).map(a => a.timeSec));
  document.getElementById('kpiSpeed').textContent = (allTimes.length ? (allTimes.reduce((a, b) => a + b, 0) / allTimes.length).toFixed(1) : '0') + 's';
  document.getElementById('kpiMiskon').textContent = quizResultsF.flatMap(r => r.answers || []).filter(a => a.misconception).length + miskonL.length;

  const perQ = QUESTIONS.map((q, i) => {
    const ts = quizResultsF.flatMap(r => (r.answers || []).filter(a => a.q === i).map(a => a.timeSec));
    return ts.length ? (ts.reduce((a, b) => a + b, 0) / ts.length) : 0;
  });
  drawChart('chartSpeed', 'bar', { labels: QUESTIONS.map((q, i) => 'Soal ' + (i + 1)), datasets: [{ label: 'Waktu rata-rata (detik)', data: perQ, backgroundColor: '#2A9D8F' }] });

  const typeCounts = {};
  quizResultsF.forEach(r => (r.answers || []).forEach(a => { if (a.misconception) typeCounts[a.misconception] = (typeCounts[a.misconception] || 0) + 1; }));
  miskonL.forEach(m => { const t = m.type || 'Arena Gim'; typeCounts[t] = (typeCounts[t] || 0) + 1; });
  drawChart('chartMiskon', 'doughnut', {
    labels: Object.keys(typeCounts).length ? Object.keys(typeCounts) : ['Belum ada data'],
    datasets: [{ data: Object.keys(typeCounts).length ? Object.values(typeCounts) : [1], backgroundColor: ['#E76F51', '#F2A93B', '#7B6EF6', '#3FA7D6', '#8AC542'] }]
  });

  const pre = quizResultsF.filter(r => r.mode === 'pretest'), post = quizResultsF.filter(r => r.mode === 'posttest');
  drawChart('chartPrePost', 'bar', {
    labels: ['Pretest', 'Posttest'],
    datasets: [{ label: 'Skor rata-rata (%)', data: [pre.length ? Math.round(pre.reduce((s, r) => s + r.score, 0) / pre.length) : 0, post.length ? Math.round(post.reduce((s, r) => s + r.score, 0) / post.length) : 0], backgroundColor: ['#F2A93B', '#2A9D8F'] }]
  }, true);
  renderNGain(quizResultsF, dashCounts.quizResults >= dashLimitQuiz);
}
// Beri tahu guru bila data terpotong oleh batas baca, dan sediakan tombol untuk memuat lebih banyak.
function renderLimitNote() {
  let box = document.getElementById('dashLimitNote');
  if (!box) {
    box = document.createElement('div');
    box.id = 'dashLimitNote';
    box.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px;font-size:.85rem;color:#6b6f8a';
    document.querySelector('#dashContent .kpi-row').before(box);
  }
  const truncated = dashCounts.gameStats >= dashLimitGame ||
    dashCounts.quizResults >= dashLimitQuiz ||
    dashCounts.miskonLog >= dashLimitMiskon;
  box.replaceChildren();
  const t = document.createElement('span');
  t.textContent = truncated
    ? `Menampilkan data terbaru per koleksi (gim ${dashCounts.gameStats}, tes ${dashCounts.quizResults}, miskon ${dashCounts.miskonLog}; bukan seluruh histori). Tekan "Muat lagi" untuk menambah.`
    : `Semua data dalam batas saat ini termuat (gim ${dashCounts.gameStats}, tes ${dashCounts.quizResults}, miskon ${dashCounts.miskonLog}).`;
  box.appendChild(t);
  if (truncated) {
    const b = document.createElement('button');
    b.className = 'btn btn-primary';
    b.style.padding = '6px 12px';
    b.textContent = `Muat ${DASH_STEP} lagi`;
    b.disabled = dashFetchInFlight;
    b.addEventListener('click', loadMoreDashboardData);
    box.appendChild(b);
  }
}
function loadMoreDashboardData() {
  if (dashFetchInFlight) return;
  dashLimitGame += DASH_STEP;
  dashLimitQuiz += DASH_STEP;
  dashLimitMiskon += DASH_STEP;
  if (dashLiveMode) {
    cleanupDashboardListeners();
    registerSmartDashboardListeners();
    renderDashboard();
  } else {
    fetchDashboardOnce();
  }
}
function setDashboardLiveMode(live) {
  const nextMode = Boolean(live);
  if (nextMode === dashLiveMode) return;
  dashLiveMode = nextMode;
  cleanupDashboardListeners();
  renderDashboard();
  if (!document.getElementById('dashboard')?.classList.contains('active') || !teacherAuthorized) return;
  if (dashLiveMode) registerSmartDashboardListeners();
  else fetchDashboardOnce();
}
// N-Gain berpasangan per siswa: pretest PERTAMA vs posttest TERAKHIR = (post - pre) / (100 - pre)
function renderNGain(results, dataTruncated = false) {
  let box = document.getElementById('ngainBox');
  if (!box) {
    box = document.createElement('div');
    box.id = 'ngainBox';
    box.className = 'card';
    box.style.marginTop = '20px';
    document.getElementById('chartPrePost').closest('.card').after(box);
  }
  const byS = new Map();
  results.forEach(r => {
    const k = studentKey(r);
    if (!byS.has(k)) byS.set(k, { name: r.studentName || 'Anonim', pre: null, post: null });
    const e = byS.get(k), t = timestampValue(r.createdAt ?? r.ts), s = Number(r.score) || 0;
    if (r.mode === 'pretest' && (!e.pre || t < e.pre.t)) e.pre = { t, s };
    if (r.mode === 'posttest' && (!e.post || t > e.post.t)) e.post = { t, s };
  });
  const cat = g => g >= 0.7 ? 'Tinggi' : g >= 0.3 ? 'Sedang' : 'Rendah';
  const rows = [...byS.values()].filter(e => e.pre && e.post && e.pre.s < 100)
    .map(e => ({ name: e.name, pre: e.pre.s, post: e.post.s, g: (e.post.s - e.pre.s) / (100 - e.pre.s) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  box.replaceChildren(); // DOM API + textContent -> aman dari XSS
  const h = document.createElement('h3'); h.style.marginTop = '0'; h.textContent = 'N-Gain per Siswa (pretest pertama → posttest terakhir)';
  box.appendChild(h);
  if (dataTruncated) {
    const warning = document.createElement('p');
    warning.className = 'empty';
    warning.textContent = 'N-Gain mungkin belum lengkap karena data dipotong batas baca.';
    box.appendChild(warning);
  }
  if (!rows.length) {
    const p = document.createElement('p'); p.className = 'empty';
    p.textContent = 'Belum ada siswa yang memiliki pretest dan posttest.';
    box.appendChild(p); return;
  }
  const avg = rows.reduce((s, r) => s + r.g, 0) / rows.length;
  const sum = document.createElement('p');
  sum.style.cssText = 'font-weight:600;margin:0 0 12px';
  sum.textContent = `Rata-rata N-Gain: ${avg.toFixed(2)} (${cat(avg)}) · ${rows.length} siswa berpasangan`;
  box.appendChild(sum);
  const wrap = document.createElement('div'); wrap.style.overflowX = 'auto';
  const table = document.createElement('table'); table.className = 'eqtable';
  const head = table.createTHead().insertRow();
  ['Nama Siswa', 'Pretest', 'Posttest', 'N-Gain', 'Kategori'].forEach(t => { const th = document.createElement('th'); th.textContent = t; head.appendChild(th); });
  const body = table.createTBody();
  rows.forEach(r => {
    const tr = body.insertRow();
    [r.name, r.pre + '%', r.post + '%', r.g.toFixed(2), cat(r.g)].forEach(v => tr.insertCell().textContent = v);
  });
  wrap.appendChild(table); box.appendChild(wrap);
}
function renderGameStatsTable(records) {
  const tbody = document.getElementById('gameStatsRows');
  tbody.replaceChildren();
  if (!records.length) {
    const cell = tbody.insertRow().insertCell();
    cell.colSpan = 4; cell.className = 'empty'; cell.textContent = 'Belum ada sesi gim untuk pilihan ini.';
    return;
  }
  records.forEach(record => {
    const row = tbody.insertRow();
    [record.studentName || 'Anonim', record.level ?? '—', record.score ?? '—', record.accuracy == null ? '—' : `${record.accuracy}%`].forEach(v => row.insertCell().textContent = String(v));
  });
}
let chartLibPromise = null;
function ensureChartLib() { // Chart.js dimuat hanya saat dashboard guru dibuka
  if (window.Chart) return Promise.resolve();
  if (!chartLibPromise) {
    chartLibPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js';
      el.onload = resolve;
      el.onerror = () => { chartLibPromise = null; reject(new Error('Chart.js gagal dimuat')); };
      document.head.appendChild(el);
    });
  }
  return chartLibPromise;
}
function drawChart(id, type, data, horizontal) {
  if (!window.Chart) { ensureChartLib().then(() => drawChart(id, type, data, horizontal)).catch(e => console.warn(e.message)); return; }
  const ctx = document.getElementById(id).getContext('2d');
  if (charts[id]) charts[id].destroy();
  charts[id] = new Chart(ctx, { type, data, options: { animation: false, indexAxis: horizontal ? 'y' : 'x', plugins: { legend: { display: type === 'doughnut' } }, scales: type === 'doughnut' ? {} : { y: { beginAtZero: true } } } });
}
// PERBAIKAN T1: hapus per potongan (400 dokumen) sampai habis, tidak memuat seluruh koleksi sekaligus.
// Catatan: Firestore tetap menghitung 1 baca per dokumen yang dihapus; yang berubah adalah
// memori aman, dan proses berhenti rapi bila kuota habis (data yang sudah terhapus tetap terhapus).
async function deleteQueryInChunks(baseQuery) {
  let total = 0;
  while (true) {
    const snap = await getDocs(query(baseQuery, limit(400)));
    if (snap.empty) break;
    const batch = writeBatch(db);
    snap.docs.forEach(d => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
    if (snap.size < 400) break;
  }
  return total;
}
async function resetData() {
  if (!fbReady) { alert('Firebase belum tersambung.'); return; }
  if (!currentIsTeacher()) { alert('Hanya akun guru yang dapat menghapus data.'); return; }
  const filterName = document.getElementById('studentSel').value;
  if (!confirm(filterName === '__all__' ? 'Hapus SEMUA data seluruh siswa dari server Firebase?' : `Hapus semua data milik "${document.getElementById('studentSel').selectedOptions[0].textContent}"?`)) return;
  let deleted = 0;
  try {
    for (const col of Object.values(FIRESTORE_COLLECTIONS)) {
      const base = filterName === '__all__'
        ? collection(db, col)
        : filterName.startsWith('name:')
          ? query(collection(db, col), where('studentName', '==', filterName.slice(5)))
          : query(collection(db, col), where('studentUid', '==', filterName));
      deleted += await deleteQueryInChunks(base);
    }
    alert(`Selesai: ${deleted} dokumen dihapus.`);
  } catch (e) {
    alert(e?.code === 'resource-exhausted'
      ? `Kuota harian Firebase habis. ${deleted} dokumen sudah terhapus; lanjutkan setelah kuota pulih (sekitar pukul 16.00 WITA).`
      : 'Gagal menghapus data: ' + e.message);
  }
}

Object.assign(window, { checkMiskon, closeScaffold, startQuiz, renderDashboard, resetData, setDashboardLiveMode });