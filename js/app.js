// ==================== KONFIGURASI UTAMA ====================
const DEFAULT_GOOGLE_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwMXLtM4WQwOCoDDb-lNpJfyBJR1BP2pRM6CnobiAhdca3hMYhBgw5LaPrA2sMKl-VkbQ/exec';
const ADMIN_MASTER_PIN = 'MjMxMTI2'; // PIN Login Admin: 231126
const PROCTOR_UNLOCK_PIN = '112233'; // PIN Default Pengawas Buka Kunci Layar Siswa

// Interval Hemat Kuota & Anti-Lonjakan Beban Tinggi
const CHECKPOINT_INTERVAL_MS = 4 * 60 * 1000; // Kirim checkpoint server tiap 4 menit
const UNLOCK_POLL_BASE_MS = 10000;          // Cek remote unlock tiap ~10 detik saat layar terkunci
const PENDING_SUBMIT_QUEUE_KEY = 'ecendekia_pending_submit_v1';

const SESSION_DOT_PALETTE = [
  '#b91c1c', // Merah Marun
  '#1d4ed8', // Biru Royal
  '#047857', // Hijau Zamrud
  '#d97706', // Amber / Oranye
  '#7c3aed', // Ungu
  '#0e7490', // Teal / Cyan
  '#be185d', // Magenta
  '#4338ca'  // Indigo
];

function getActiveProctorPin() {
  return localStorage.getItem('cendekia_custom_proctor_pin') || PROCTOR_UNLOCK_PIN;
}

function renderProctorPinReminder() {
  const displayEl = document.getElementById('activeProctorPinDisplay');
  if (displayEl) {
    displayEl.innerText = getActiveProctorPin();
  }
}

function generateRandomProctorPin() {
  const randomPin = Math.floor(100000 + Math.random() * 900000).toString();
  const input = document.getElementById('customProctorPinInput');
  if (input) input.value = randomPin;
}

async function syncProctorPinFromCloud() {
  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_proctor_pin&t=${Date.now()}`);
    const data = await res.json();
    if (data && data.status === 'ok' && data.proctorPin) {
      const cleanPin = String(data.proctorPin).trim().toUpperCase();
      localStorage.setItem('cendekia_custom_proctor_pin', cleanPin);
      renderProctorPinReminder();
      return cleanPin;
    }
  } catch (_) {}
  return getActiveProctorPin();
}

async function saveCustomProctorPin(e) {
  e.preventDefault();
  const input = document.getElementById('customProctorPinInput');
  const btn = document.getElementById('btnSaveProctorPin');
  const newPin = (input ? input.value : '').trim().toUpperCase();

  if (newPin.length < 4) {
    alert('Kode buka kunci minimal 4 karakter.');
    return;
  }

  localStorage.setItem('cendekia_custom_proctor_pin', newPin);
  renderProctorPinReminder();
  if (input) input.value = '';

  if (btn) btn.disabled = true;

  try {
    await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=save_proctor_pin&proctorPin=${encodeURIComponent(newPin)}&t=${Date.now()}`);
  } catch (_) {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'save_proctor_pin',
        proctorPin: newPin
      })
    }).catch(() => {});
  } finally {
    if (btn) {
      btn.disabled = false;
      const ori = btn.innerText;
      btn.innerText = 'Tersimpan ✓';
      setTimeout(() => { btn.innerText = ori; }, 1800);
    }
  }
}

const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const ALLOWED_CLASSES = ['5 SD', '6 SD', '7 SMP', '8 SMP', '9 SMP', '10 SMA', '11 SMA', '12 SMA'];

let availablePackets = [];
let matchedPacketObj = null;
let activePacket = null;
let studentInfo = { name: '', school: '', targetClass: '', stuClass: '' };
let studentAnswers = {};
let doubtQuestions = {};
let currentQIndex = 0;
let activeSubjectFilter = 'ALL';
let remainingSeconds = 0;
let initialAllocatedSeconds = 0;
let examStartedAtMs = 0;
let timerInterval = null;
let heartbeatInterval = null;
let lastResultPayload = null;

// Admin State
let adminQuestions = [];
let adminSubjects = ['Umum'];
let adminClockInterval = null;
let dashboardCalDate = new Date();
let selectedCalDateKey = '';
let adminPreviewIndex = 0;
let previewQuestionsSource = [];
let previewSourceTitle = '';

// Anti-Curang & Screen Lock State
let isExamRunning = false;
let isScreenLocked = false;
let tabSwitchCount = 0;
let examSessionId = '';
let remoteUnlockPoller = null;

// Rekap, Monitoring & Sesi Aktif State + Pagination & Search
let allRecapRows = [];
let filteredRecapRows = [];
let allLockedRows = [];
let allActiveSessions = [];
let recapCurrentPage = 1;
let recapPageSize = 10;

// Delete Mode State (Rekap Nilai & Monitoring)
const deleteModeState = {
  lock: { active: false, selectedIds: new Set() },
  recap: { active: false, selectedIds: new Set() }
};

function refreshIcons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

function closeModal(modalId) {
  const el = document.getElementById(modalId);
  if (el) el.classList.add('hidden');
}

// ==================== 1. PORTAL LOGIN IDENTITAS -> TOKEN PENENTU KELAS ====================
function switchPortalRole(role) {
  const tabStu = document.getElementById('tabRoleStudent');
  const tabAdm = document.getElementById('tabRoleAdmin');
  const paneStu = document.getElementById('studentLoginPane');
  const paneAdm = document.getElementById('adminLoginPane');

  if (role === 'admin') {
    tabStu.classList.remove('active');
    tabAdm.classList.add('active');
    paneStu.classList.add('hidden');
    paneAdm.classList.remove('hidden');

    const pinInput = document.getElementById('adminPinInput');
    const pinErr = document.getElementById('adminPinError');
    if (pinInput) {
      pinInput.value = '';
      setTimeout(() => pinInput.focus(), 50);
    }
    if (pinErr) pinErr.classList.add('hidden');
  } else {
    tabAdm.classList.remove('active');
    tabStu.classList.add('active');
    paneAdm.classList.add('hidden');
    paneStu.classList.remove('hidden');
  }
  refreshIcons();
}

// Logika lama tetap dipertahankan untuk menghitung rentang jadwal startTime - endTime
function getEffectivePacketDurationMinutes(pkt) {
  const manualMins = parseInt(pkt?.duration) || 60;
  if (pkt?.startTime && pkt?.endTime) {
    const startMs = new Date(pkt.startTime).getTime();
    const endMs = new Date(pkt.endTime).getTime();
    if (!isNaN(startMs) && !isNaN(endMs) && endMs > startMs) {
      return Math.max(1, Math.round((endMs - startMs) / 60000));
    }
  }
  return manualMins;
}

// Menentukan durasi tampilan & timer yang wajar tanpa memunculkan angka ribuan menit
function getDisplayPacketDurationMinutes(pkt) {
  const rawManual = parseInt(pkt?.duration, 10);
  const effectiveMins = getEffectivePacketDurationMinutes(pkt);

  // Jika hasil selisih jadwal <= 180 menit, pakai nilai efektif tersebut
  if (effectiveMins <= 180) {
    return effectiveMins;
  }

  // Jika hasil selisih jadwal sangat panjang (multi-hari), fallback ke durasi ujian wajar (<= 180m)
  if (!isNaN(rawManual) && rawManual > 0 && rawManual <= 180) {
    return rawManual;
  }

  return 60;
}

// Format durasi menit agar lebih rapi di kartu paket (misal: 90 -> "1 Jam 30 Menit", 60 -> "1 Jam", 45 -> "45 Menit")
function formatPacketDurationLabel(totalMinutes) {
  const mins = Math.max(1, parseInt(totalMinutes, 10) || 60);
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hours} Jam ${remMins} Menit` : `${hours} Jam`;
  }
  return `${mins} Menit`;
}

function isPacketScheduledNow(pkt) {
  const now = Date.now();
  if (pkt.startTime) {
    const startMs = new Date(pkt.startTime).getTime();
    if (!isNaN(startMs) && now < startMs) return { active: false, status: 'upcoming', startMs };
  }
  if (pkt.endTime) {
    const endMs = new Date(pkt.endTime).getTime();
    if (!isNaN(endMs) && now > endMs) return { active: false, status: 'expired', endMs };
  }
  return { active: true, status: 'live' };
}

async function loadAllAvailablePackets() {
  let cloudPackets = [];
  let localPackets = [];

  try {
    const resCloud = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_packets&t=${Date.now()}`);
    const dataCloud = await resCloud.json();
    if (dataCloud.status === 'ok' && Array.isArray(dataCloud.packets)) {
      cloudPackets = dataCloud.packets.map(p => ({ ...p, source: 'cloud' }));
    }
  } catch (_) {}

  try {
    const resLocal = await fetch(`paket/manifest.json?t=${Date.now()}`);
    if (resLocal.ok) {
      const arr = await resLocal.json();
      localPackets = (arr || []).map(p => ({ ...p, source: 'local' }));
    }
  } catch (_) {}

  availablePackets = [...cloudPackets, ...localPackets];
  renderDashboardCalendar();
  updateAdminDashboardStats();
}

async function handleTokenRoutingLogin(e) {
  e.preventDefault();
  const errEl = document.getElementById('tokenErrorMsg');
  const submitBtn = document.getElementById('btnVerifyTokenSubmit');
  errEl.classList.add('hidden');

  const name = document.getElementById('stuName').value.trim();
  const school = document.getElementById('stuSchool').value.trim();
  const classLevel = document.getElementById('stuClassLevel').value.trim();
  const participantNo = document.getElementById('stuParticipantNo').value.trim();
  const stuClassDetail = participantNo ? `${classLevel} / ${participantNo}` : `${classLevel} (Internal)`;
  const inputToken = document.getElementById('stuToken').value.trim().toUpperCase();

  if (!inputToken) return;

  submitBtn.disabled = true;
  submitBtn.innerText = 'Mencocokkan Token...';

  try {
    if (availablePackets.length === 0) {
      await loadAllAvailablePackets();
    }

    let foundPacket = availablePackets.find(
      p => (p.token || '').trim().toUpperCase() === inputToken
    );

    if (!foundPacket) {
      for (const pkt of availablePackets) {
        if (!pkt.questions && pkt.file) {
          try {
            const res = await fetch(`paket/${pkt.file}?t=${Date.now()}`);
            if (res.ok) {
              const fullData = await res.json();
              if ((fullData.token || '').trim().toUpperCase() === inputToken) {
                foundPacket = fullData;
                break;
              }
            }
          } catch (_) {}
        }
      }
    }

    if (!foundPacket) {
      errEl.innerText = 'Token ujian tidak ditemukan. Pastikan huruf & angka token benar.';
      errEl.classList.remove('hidden');
      return;
    }

    if (!foundPacket.questions && foundPacket.file) {
      const res = await fetch(`paket/${foundPacket.file}?t=${Date.now()}`);
      if (!res.ok) throw new Error('File soal tidak ditemukan');
      foundPacket = await res.json();
    }

    const targetClass = (foundPacket.targetClass || '6 SD').trim();
    const sched = isPacketScheduledNow(foundPacket);

    matchedPacketObj = foundPacket;
    studentInfo = {
      name,
      school,
      targetClass,
      stuClass: `${targetClass} (${stuClassDetail})`
    };

    const roleSwitcher = document.querySelector('.role-tab-switcher');
    if (roleSwitcher) roleSwitcher.classList.add('hidden');

    document.getElementById('studentIdentityStep').classList.add('hidden');
    document.getElementById('studentConfirmPacketStep').classList.remove('hidden');

    document.getElementById('detectedClassBadge').innerText = `Kelas ${targetClass}`;
    document.getElementById('confirmStudentIdentityLine').innerText =
      `Peserta: ${name} • ${school} (${stuClassDetail})`;

    const qCount = foundPacket.questionCount || (foundPacket.questions ? foundPacket.questions.length : 0);
    const displayDuration = getDisplayPacketDurationMinutes(foundPacket);
    const durationBadgeText = formatPacketDurationLabel(displayDuration);
    const launchBtn = document.getElementById('btnLaunchDetectedExam');
    let schedBadgeHtml = `<span class="pkt-mini-pill" style="background:#15803d;">JADWAL AKTIF</span>`;

    if (sched.status === 'upcoming') {
      const dt = new Date(sched.startMs).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
      schedBadgeHtml = `<span class="pkt-mini-pill" style="background:#d97706;">Mulai: ${dt} WIB</span>`;
      launchBtn.disabled = true;
      launchBtn.innerText = 'Jadwal Ujian Belum Dimulai';
    } else if (sched.status === 'expired') {
      schedBadgeHtml = `<span class="pkt-mini-pill" style="background:#4b5563;">JADWAL BERAKHIR</span>`;
      launchBtn.disabled = true;
      launchBtn.innerText = 'Jadwal Ujian Sudah Ditutup';
    } else {
      launchBtn.disabled = false;
      launchBtn.innerText = `Mulai Ujian Kelas ${targetClass}`;
    }

    document.getElementById('matchedPacketCardContainer').innerHTML = `
      <div class="packet-select-item">
        <div class="packet-item-info">
          <strong>${foundPacket.title}</strong>
          <div class="packet-item-sub">${foundPacket.subtitle || `Paket Ujian Khusus Kelas ${targetClass}`}</div>
          <div class="packet-item-badges">
            <span class="pkt-mini-pill">Kelas ${targetClass}</span>
            <span class="pkt-mini-pill">${qCount} Soal</span>
            <span class="pkt-mini-pill">${durationBadgeText}</span>
            ${schedBadgeHtml}
          </div>
        </div>
        <span class="packet-item-arrow">
          <i data-lucide="check-circle-2"></i>
        </span>
      </div>
    `;
    refreshIcons();
  } catch (err) {
    errEl.innerText = 'Gagal memeriksa token ke server. Periksa koneksi internetmu.';
    errEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerText = 'Masuk';
  }
}

function backToIdentityStep() {
  matchedPacketObj = null;
  const roleSwitcher = document.querySelector('.role-tab-switcher');
  if (roleSwitcher) roleSwitcher.classList.remove('hidden');

  document.getElementById('studentConfirmPacketStep').classList.add('hidden');
  document.getElementById('studentIdentityStep').classList.remove('hidden');
  refreshIcons();
}

function launchConfirmedExam() {
  if (!matchedPacketObj) return;
  const sched = isPacketScheduledNow(matchedPacketObj);
  if (!sched.active) {
    alert('Jadwal ujian ini belum aktif atau sudah selesai.');
    return;
  }
  activePacket = matchedPacketObj;

  try {
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch (_) {}

  startExamSession();
}

// ==================== 2. SESI UJIAN CBT, CHECKPOINT BERKALA, MULTI-SECTION & HOTS ====================
function getStorageBackupKey() {
  const slug = (activePacket?.title || 'paket').replace(/\s+/g, '_');
  const stu = (studentInfo?.name || 'siswa').replace(/\s+/g, '_');
  return `ecendekia_backup_${slug}_${stu}`;
}

function saveProgressLocally() {
  if (!activePacket) return;
  try {
    localStorage.setItem(getStorageBackupKey(), JSON.stringify({
      studentAnswers,
      doubtQuestions,
      remainingSeconds,
      examStartedAtMs,
      tabSwitchCount,
      isScreenLocked,
      examSessionId
    }));
  } catch (_) {}
}

function getAnsweredCountNow() {
  if (!activePacket || !activePacket.questions) return 0;
  let answered = 0;
  for (let i = 0; i < activePacket.questions.length; i++) {
    if (isQuestionAnswered(i)) answered++;
  }
  return answered;
}

async function sendStudentSessionHeartbeat(status = 'IN_PROGRESS') {
  if (!activePacket || !examSessionId) return;
  const totalQ = (activePacket.questions || []).length;
  const answeredQ = getAnsweredCountNow();
  const minsLeft = Math.max(0, Math.ceil(remainingSeconds / 60));

  try {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'session_heartbeat',
        sessionId: examSessionId,
        studentName: studentInfo.name,
        stuClass: studentInfo.stuClass,
        school: studentInfo.school,
        packetTitle: activePacket.title,
        answeredCount: answeredQ,
        totalQuestions: totalQ,
        remainingMinutes: minsLeft,
        status: status,
        updatedAtMs: Date.now(),
        timestamp: new Date().toLocaleString('id-ID')
      })
    });
  } catch (_) {}
}

function startStudentHeartbeatLoop() {
  if (heartbeatInterval) clearInterval(heartbeatInterval);

  // Jeda awal acak (0 - 6 detik) saat mulai ujian agar ratusan siswa tidak menembak server bersamaan
  const initialJitter = Math.floor(Math.random() * 6000);
  setTimeout(() => {
    if (isExamRunning && navigator.onLine) {
      sendStudentSessionHeartbeat(isScreenLocked ? 'LOCKED' : 'IN_PROGRESS');
    }
  }, initialJitter);

  // Checkpoint berkala tiap 4 menit (hemat kuota Apps Script, data per detik sudah aman di localStorage)
  heartbeatInterval = setInterval(() => {
    if (!isExamRunning) return;
    saveProgressLocally();
    if (navigator.onLine) {
      sendStudentSessionHeartbeat(isScreenLocked ? 'LOCKED' : 'IN_PROGRESS');
    }
  }, CHECKPOINT_INTERVAL_MS);
}

function startExamSession() {
  syncProctorPinFromCloud();

  studentAnswers = {};
  doubtQuestions = {};
  currentQIndex = 0;
  activeSubjectFilter = 'ALL';
  examStartedAtMs = Date.now();

  let durationSec = getDisplayPacketDurationMinutes(activePacket) * 60;
  if (activePacket.endTime) {
    const endMs = new Date(activePacket.endTime).getTime();
    if (!isNaN(endMs) && endMs > Date.now()) {
      const untilEndSec = Math.floor((endMs - Date.now()) / 1000);
      durationSec = Math.min(durationSec, untilEndSec);
    }
  }

  remainingSeconds = durationSec;
  initialAllocatedSeconds = durationSec;
  tabSwitchCount = 0;
  isScreenLocked = false;
  isExamRunning = true;
  examSessionId = `SES_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

  const saved = localStorage.getItem(getStorageBackupKey());
  let wasLockedBeforeRefresh = false;

  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed.studentAnswers) studentAnswers = parsed.studentAnswers;
      if (parsed.doubtQuestions) doubtQuestions = parsed.doubtQuestions;
      if (parsed.remainingSeconds > 10) remainingSeconds = Math.min(durationSec, parsed.remainingSeconds);
      if (parsed.examStartedAtMs) examStartedAtMs = parsed.examStartedAtMs;
      if (parsed.tabSwitchCount) tabSwitchCount = parsed.tabSwitchCount;
      if (parsed.examSessionId) examSessionId = parsed.examSessionId;
      if (parsed.isScreenLocked) wasLockedBeforeRefresh = true;
    } catch (_) {}
  }

  document.getElementById('homeScreen').classList.add('hidden');
  document.getElementById('examScreen').classList.remove('hidden');

  document.getElementById('topbarStudentName').innerText = `${studentInfo.name} • ${studentInfo.stuClass}`;
  document.getElementById('topbarPacketTitle').innerText = `${activePacket.title} • ${studentInfo.school}`;

  renderSubjectSectionsBar();
  renderCBTQuestion();
  renderNumberGrid();
  startCountdownTimer();
  startStudentHeartbeatLoop();
  refreshIcons();

  if (wasLockedBeforeRefresh) {
    triggerScreenLock('Percobaan memuat ulang halaman saat layar terkunci', true);
  }
}

function renderSubjectSectionsBar() {
  const bar = document.getElementById('examSectionsBar');
  if (!bar) return;

  const questions = activePacket.questions || [];
  const subjects = [...new Set(questions.map(q => (q.subject || '').trim()).filter(Boolean))];

  if (subjects.length <= 1) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  const allBtn = `<button type="button" class="sec-pill-btn ${activeSubjectFilter === 'ALL' ? 'active' : ''}" onclick="jumpToSubjectSection('ALL')">Semua Mapel (${questions.length})</button>`;
  const subBtns = subjects.map(sub => {
    const count = questions.filter(q => (q.subject || '').trim() === sub).length;
    return `<button type="button" class="sec-pill-btn ${activeSubjectFilter === sub ? 'active' : ''}" onclick="jumpToSubjectSection('${sub.replace(/'/g, "\\'")}')">${sub} (${count})</button>`;
  }).join('');

  bar.innerHTML = allBtn + subBtns;
}

function jumpToSubjectSection(subjectName) {
  activeSubjectFilter = subjectName;
  const questions = activePacket.questions || [];
  if (subjectName !== 'ALL') {
    const firstIdx = questions.findIndex(q => (q.subject || '').trim() === subjectName);
    if (firstIdx !== -1) currentQIndex = firstIdx;
  }
  renderSubjectSectionsBar();
  renderCBTQuestion();
  renderNumberGrid();
}

function startCountdownTimer() {
  if (timerInterval) clearInterval(timerInterval);
  const displayEl = document.getElementById('timerDisplay');
  const badgeEl = document.getElementById('timerBadge');

  const updateUI = () => {
    const safeSec = Math.max(0, remainingSeconds);
    const hours = Math.floor(safeSec / 3600);
    const mins = Math.floor((safeSec % 3600) / 60);
    const secs = safeSec % 60;

    displayEl.innerText = hours > 0
      ? `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;

    if (safeSec <= 300) badgeEl.classList.add('danger');
    else badgeEl.classList.remove('danger');
  };

  updateUI();
  timerInterval = setInterval(() => {
    if (activePacket && activePacket.endTime) {
      const endMs = new Date(activePacket.endTime).getTime();
      if (!isNaN(endMs) && Date.now() >= endMs) {
        clearInterval(timerInterval);
        finalizeAndSubmitExam();
        return;
      }
    }

    if (isScreenLocked) return;
    remainingSeconds--;
    saveProgressLocally();
    if (remainingSeconds <= 0) {
      clearInterval(timerInterval);
      finalizeAndSubmitExam();
      return;
    }
    updateUI();
  }, 1000);
}

// ==================== ANTI-CURANG: SCREEN LOCK & DUAL UNLOCK ====================
document.addEventListener('visibilitychange', () => {
  if (document.hidden && isExamRunning && !isScreenLocked) {
    triggerScreenLock('Meninggalkan tab / layar browser ujian');
  }
});

window.addEventListener('blur', () => {
  if (isExamRunning && !isScreenLocked) {
    triggerScreenLock('Membuka aplikasi lain / keluar jendela ujian');
  }
});

function stopRemoteUnlockPolling() {
  if (remoteUnlockPoller) {
    clearTimeout(remoteUnlockPoller);
    remoteUnlockPoller = null;
  }
}

function startRemoteUnlockPolling() {
  stopRemoteUnlockPolling();

  const pollOnce = async () => {
    if (!isScreenLocked || !isExamRunning) return;
    await checkRemoteUnlockManual(true);
    if (isScreenLocked && isExamRunning) {
      const jitter = Math.floor(Math.random() * 2500);
      remoteUnlockPoller = setTimeout(pollOnce, UNLOCK_POLL_BASE_MS + jitter);
    }
  };

  const initialJitter = Math.floor(Math.random() * 2000);
  remoteUnlockPoller = setTimeout(pollOnce, UNLOCK_POLL_BASE_MS + initialJitter);
}

function triggerScreenLock(reason, isRestore = false) {
  if (!isRestore) {
    tabSwitchCount++;
  }
  isScreenLocked = true;
  saveProgressLocally();

  const modal = document.getElementById('screenLockModal');
  if (modal) {
    const reasonEl = document.getElementById('lockReasonText');
    if (reasonEl) {
      reasonEl.innerText = 'Sesi ujian dijeda sementara. Hubungi pengawas atau tunggu Admin membuka kunci.';
    }
    const pinInput = document.getElementById('supervisorUnlockPin');
    if (pinInput) pinInput.value = '';
    const pinErr = document.getElementById('unlockPinError');
    if (pinErr) pinErr.classList.add('hidden');
    modal.classList.remove('hidden');
    refreshIcons();
  }

  sendLockEventToCloud('lock_student');
  sendStudentSessionHeartbeat('LOCKED');
  startRemoteUnlockPolling();
}

async function sendLockEventToCloud(actionType) {
  try {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: actionType,
        sessionId: examSessionId,
        studentName: studentInfo.name,
        stuClass: studentInfo.stuClass,
        school: studentInfo.school,
        packetTitle: activePacket.title,
        violations: tabSwitchCount,
        timestamp: new Date().toLocaleString('id-ID')
      })
    });
  } catch (_) {}
}

async function attemptPinUnlock(e) {
  e.preventDefault();
  const inputEl = document.getElementById('supervisorUnlockPin');
  const pin = (inputEl ? inputEl.value : '').trim().toUpperCase();
  const latestPin = await syncProctorPinFromCloud();

  if (pin === latestPin.toUpperCase()) {
    unlockStudentScreen('PIN Pengawas Lokal');
  } else {
    const pinErr = document.getElementById('unlockPinError');
    if (pinErr) pinErr.classList.remove('hidden');
  }
}

async function checkRemoteUnlockManual(isSilent = false) {
  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=check_lock_status&sessionId=${encodeURIComponent(examSessionId)}&t=${Date.now()}`);
    const data = await res.json();
    if (data.status === 'unlocked') {
      unlockStudentScreen('Izin Jarak Jauh Admin');
    }
  } catch (_) {}
}

function unlockStudentScreen(methodLabel) {
  isScreenLocked = false;
  saveProgressLocally();
  stopRemoteUnlockPolling();
  closeModal('screenLockModal');

  try {
    if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch (_) {}

  const banner = document.getElementById('tabWarningBanner');
  const textEl = document.getElementById('tabWarningText');
  if (banner && textEl) {
    textEl.innerText = 'Layar ujian telah dibuka kembali. Silakan lanjutkan pengerjaan.';
    banner.classList.remove('hidden');
  }
  sendLockEventToCloud('unlock_confirmed');
  sendStudentSessionHeartbeat('IN_PROGRESS');
}

function renderCBTQuestion() {
  const questions = activePacket.questions || [];
  const q = questions[currentQIndex];
  if (!q) return;

  const total = questions.length;
  document.getElementById('cbtQuestionNum').innerText = `Soal No. ${currentQIndex + 1} dari ${total}`;

  const subBadge = document.getElementById('cbtQuestionSubject');
  if (q.subject && q.subject.trim() !== '') {
    subBadge.innerText = q.subject;
    subBadge.classList.remove('hidden');
    document.getElementById('activeSectionLabel').innerText = `Mapel: ${q.subject}`;
  } else {
    subBadge.classList.add('hidden');
    document.getElementById('activeSectionLabel').innerText = 'Lembar Ujian CBT';
  }

  const hotsBadge = document.getElementById('cbtQuestionHots');
  if (hotsBadge) {
    hotsBadge.classList.add('hidden');
  }

  let typeLabel = 'Pilihan Ganda';
  if (q.type === 'mcma') typeLabel = 'Pilihan Ganda Kompleks (MCMA)';
  else if (q.type === 'category') typeLabel = 'Pilihan Kategori';
  document.getElementById('cbtQuestionType').innerText = typeLabel;

  const imgBox = document.getElementById('cbtImageBox');
  const imgEl = document.getElementById('cbtQuestionImg');
  if (q.image) {
    imgEl.src = q.image;
    imgEl.style.display = 'block';
    imgEl.style.maxWidth = '100%';
    imgEl.style.maxHeight = '380px';
    imgEl.style.width = 'auto';
    imgEl.style.height = 'auto';
    imgEl.style.objectFit = 'contain';
    imgBox.classList.remove('hidden');
  } else {
    imgBox.classList.add('hidden');
    imgEl.src = '';
  }

  document.getElementById('cbtQuestionText').innerText = q.text || '';

  const optContainer = document.getElementById('cbtOptionsContainer');
  optContainer.innerHTML = '';

  if (q.type === 'category') {
    const categories = q.categories || ['Benar', 'Salah'];
    const statements = q.statements || [];
    const currentArr = studentAnswers[currentQIndex] || [];

    const tableWrap = document.createElement('div');
    tableWrap.className = 'cat-table-wrap';

    const thCols = categories.map(c => `<th>${c}</th>`).join('');
    const rowsHtml = statements.map((stmt, sIdx) => {
      const chosen = currentArr[sIdx] || '';
      const cells = categories.map(cat => {
        const isChecked = chosen === cat ? 'checked' : '';
        return `
          <td class="cat-radio-cell" onclick="selectCategoryCell(${sIdx}, '${cat.replace(/'/g, "\\'")}')">
            <span class="cat-radio-dot ${isChecked}"></span>
          </td>
        `;
      }).join('');
      return `<tr><td>${stmt}</td>${cells}</tr>`;
    }).join('');

    tableWrap.innerHTML = `
      <table class="cat-table">
        <thead>
          <tr><th>Pernyataan</th>${thCols}</tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    `;
    optContainer.appendChild(tableWrap);
  } else {
    const rawOptCount = parseInt(q.optionCount, 10)
      || (Array.isArray(q.options) && q.options.length ? q.options.length : 0)
      || parseInt(activePacket.optionCount, 10)
      || 4;
    const optCount = Math.max(2, Math.min(OPTION_LETTERS.length, rawOptCount));
    const letters = OPTION_LETTERS.slice(0, optCount);
    const chosenArr = studentAnswers[currentQIndex] || [];

    letters.forEach((letter, idx) => {
      const optText = (q.options && q.options[idx]) ? q.options[idx] : `Pilihan ${letter}`;
      const isSelected = chosenArr.includes(letter);

      const item = document.createElement('div');
      item.className = `option-item ${isSelected ? 'selected' : ''}`;
      item.onclick = () => selectOptionAnswer(letter, q.type === 'mcma');
      item.innerHTML = `
        <span class="opt-letter">${letter}</span>
        <span class="opt-text">${optText}</span>
      `;
      optContainer.appendChild(item);
    });
  }

  document.getElementById('cbtDoubtCheck').checked = !!doubtQuestions[currentQIndex];

  document.getElementById('btnPrevQ').disabled = currentQIndex === 0;
  const nextBtn = document.getElementById('btnNextQ');
  const bottomBar = document.getElementById('examBottomBar');

  if (currentQIndex === total - 1) {
    nextBtn.classList.add('hidden');
    bottomBar.classList.remove('hidden');
  } else {
    nextBtn.classList.remove('hidden');
    bottomBar.classList.add('hidden');
  }

  updateAnsweredCounter();
  refreshIcons();
}

function selectOptionAnswer(letter, isMcma) {
  if (isMcma) {
    let arr = studentAnswers[currentQIndex] ? [...studentAnswers[currentQIndex]] : [];
    if (arr.includes(letter)) arr = arr.filter(l => l !== letter);
    else arr.push(letter);
    arr.sort();
    studentAnswers[currentQIndex] = arr;
  } else {
    studentAnswers[currentQIndex] = [letter];
  }
  saveProgressLocally();
  renderCBTQuestion();
  renderNumberGrid();
}

function selectCategoryCell(stmtIdx, chosenCategory) {
  const totalStmts = (activePacket.questions[currentQIndex].statements || []).length;
  let arr = studentAnswers[currentQIndex] ? [...studentAnswers[currentQIndex]] : new Array(totalStmts).fill('');
  arr[stmtIdx] = chosenCategory;
  studentAnswers[currentQIndex] = arr;
  saveProgressLocally();
  renderCBTQuestion();
  renderNumberGrid();
}

function toggleDoubtCurrent() {
  doubtQuestions[currentQIndex] = document.getElementById('cbtDoubtCheck').checked;
  saveProgressLocally();
  renderNumberGrid();
}

function navigateQuestion(delta) {
  const total = activePacket.questions.length;
  const target = currentQIndex + delta;
  if (target >= 0 && target < total) {
    currentQIndex = target;
    renderCBTQuestion();
    renderNumberGrid();
  }
}

function isQuestionAnswered(idx) {
  const q = activePacket.questions[idx];
  const ans = studentAnswers[idx];
  if (!ans || ans.length === 0) return false;
  if (q.type === 'category') {
    const stmtsLen = (q.statements || []).length;
    return ans.filter(v => v && v.trim() !== '').length === stmtsLen;
  }
  return true;
}

function updateAnsweredCounter() {
  const total = activePacket.questions.length;
  const answered = getAnsweredCountNow();
  document.getElementById('answeredCountBadge').innerText = `${answered} / ${total} Terjawab`;
}

function renderNumberGrid() {
  const grid = document.getElementById('questionNumberGrid');
  grid.innerHTML = '';
  const questions = activePacket.questions || [];

  questions.forEach((q, idx) => {
    if (activeSubjectFilter !== 'ALL' && (q.subject || '').trim() !== activeSubjectFilter) {
      return;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'num-btn';

    if (doubtQuestions[idx]) btn.classList.add('doubt');
    else if (isQuestionAnswered(idx)) btn.classList.add('answered');
    if (idx === currentQIndex) btn.classList.add('current');

    btn.innerText = idx + 1;
    btn.onclick = () => {
      currentQIndex = idx;
      renderCBTQuestion();
      renderNumberGrid();
    };
    grid.appendChild(btn);
  });
}

// ==================== 3. PENILAIAN OTOMATIS & SUBMIT TAHAN LONJAKAN ====================
function openConfirmSubmitModal() {
  const total = activePacket.questions.length;
  const answered = getAnsweredCountNow();
  const unanswered = total - answered;

  document.getElementById('submitSummaryText').innerText = unanswered > 0
    ? `Kamu sudah menjawab ${answered} dari ${total} soal. Masih ada ${unanswered} soal belum lengkap. Yakin ingin mengirim sekarang?`
    : `Semua ${total} soal sudah terjawab. Kirim jawaban sekarang?`;

  document.getElementById('confirmSubmitModal').classList.remove('hidden');
  refreshIcons();
}

function calculateExamScore() {
  let totalScore = 0;
  let maxScore = 0;
  let correctCount = 0;
  let answeredCount = 0;

  let hotsCorrectCount = 0;
  let hotsTotalCount = 0;
  const subjectStats = {};
  const rawAnswersList = [];

  const mcmaRule = activePacket.mcmaRule || 'all_or_nothing';

  activePacket.questions.forEach((q, idx) => {
    const pts = parseFloat(q.points) || 1;
    maxScore += pts;
    let earnedPts = 0;
    let isCorrect = false;

    if (isQuestionAnswered(idx)) answeredCount++;

    if (q.type === 'category') {
      const userArr = studentAnswers[idx] || [];
      const keyArr = q.answer || [];
      rawAnswersList.push(`${idx + 1}:[${userArr.join(',') || '-'}]`);

      if (keyArr.length > 0) {
        let matched = 0;
        keyArr.forEach((k, sIdx) => {
          if (userArr[sIdx] && userArr[sIdx] === k) matched++;
        });

        if (matched === keyArr.length) {
          earnedPts = pts;
          isCorrect = true;
        } else if (mcmaRule === 'partial' && matched > 0) {
          earnedPts = pts * (matched / keyArr.length);
        }
      }
    } else if (q.type === 'mcma') {
      const userAns = (studentAnswers[idx] || []).slice().sort();
      const keyAns = (q.answer || []).slice().sort();
      rawAnswersList.push(`${idx + 1}:${userAns.join('+') || '-'}`);

      const isExact = userAns.length === keyAns.length && userAns.every((v, i) => v === keyAns[i]);
      if (isExact) {
        earnedPts = pts;
        isCorrect = true;
      } else if (mcmaRule === 'partial' && userAns.length > 0 && keyAns.length > 0) {
        const hasWrongOption = userAns.some(ans => !keyAns.includes(ans));
        if (!hasWrongOption) {
          earnedPts = pts * (userAns.length / keyAns.length);
        }
      }
    } else {
      const userAns = studentAnswers[idx] || [];
      const keyAns = q.answer || [];
      rawAnswersList.push(`${idx + 1}:${userAns[0] || '-'}`);

      if (userAns[0] && userAns[0] === keyAns[0]) {
        earnedPts = pts;
        isCorrect = true;
      }
    }

    totalScore += earnedPts;
    if (isCorrect) correctCount++;

    if (q.isHots) {
      hotsTotalCount++;
      if (isCorrect) hotsCorrectCount++;
    }

    const subj = (q.subject || 'Umum').trim();
    if (!subjectStats[subj]) subjectStats[subj] = { earned: 0, max: 0 };
    subjectStats[subj].earned += earnedPts;
    subjectStats[subj].max += pts;
  });

  const subjectScaledList = Object.keys(subjectStats).map(subj => {
    const s = subjectStats[subj];
    const scaled100 = s.max > 0 ? Math.round((s.earned / s.max) * 10000) / 100 : 0;
    return { subject: subj, scaled100, earned: s.earned, max: s.max };
  });

  const overallScaled100 = maxScore > 0 ? Math.round((totalScore / maxScore) * 10000) / 100 : 0;

  return {
    totalScore: Math.round(totalScore * 100) / 100,
    maxScore: Math.round(maxScore * 100) / 100,
    overallScaled100,
    correctCount,
    answeredCount,
    wrongOrEmpty: activePacket.questions.length - correctCount,
    hotsCorrectCount,
    hotsTotalCount,
    subjectScaledList,
    rawAnswersString: rawAnswersList.join(' | ')
  };
}

function formatDurationSeconds(sec) {
  const safeSec = Math.max(0, Math.floor(sec));
  const m = Math.floor(safeSec / 60);
  const s = safeSec % 60;
  return `${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}d`;
}

function savePendingSubmitLocally(payload, removeSessionId = null) {
  try {
    const raw = localStorage.getItem(PENDING_SUBMIT_QUEUE_KEY);
    let queue = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(queue)) queue = queue && queue.name ? [queue] : [];

    if (removeSessionId) {
      queue = queue.filter(item => String(item.sessionId || '') !== String(removeSessionId));
    }

    if (payload && payload.name) {
      const sid = String(payload.sessionId || '').trim();
      queue = queue.filter(item => String(item.sessionId || '').trim() !== sid);
      queue.push(payload);
    }

    if (queue.length > 0) {
      localStorage.setItem(PENDING_SUBMIT_QUEUE_KEY, JSON.stringify(queue));
    } else {
      localStorage.removeItem(PENDING_SUBMIT_QUEUE_KEY);
    }
  } catch (_) {}
}

async function flushPendingSubmitIfAny() {
  try {
    const raw = localStorage.getItem(PENDING_SUBMIT_QUEUE_KEY);
    if (!raw || !navigator.onLine) return;
    const parsed = JSON.parse(raw);
    const queue = Array.isArray(parsed) ? parsed : (parsed && parsed.name ? [parsed] : []);

    for (const pendingPayload of queue) {
      if (pendingPayload && pendingPayload.name) {
        lastResultPayload = pendingPayload;
        await sendPayloadWithRetry(pendingPayload, 3);
      }
    }
  } catch (_) {}
}

async function finalizeAndSubmitExam() {
  isExamRunning = false;
  isScreenLocked = false;
  if (timerInterval) clearInterval(timerInterval);
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  stopRemoteUnlockPolling();
  closeModal('confirmSubmitModal');
  closeModal('screenLockModal');

  try {
    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
  } catch (_) {}

  const usedSeconds = Math.max(1, initialAllocatedSeconds - remainingSeconds);
  const durationFormatted = formatDurationSeconds(usedSeconds);

  const result = calculateExamScore();
  localStorage.removeItem(getStorageBackupKey());

  document.getElementById('examScreen').classList.add('hidden');
  document.getElementById('resultScreen').classList.remove('hidden');

  document.getElementById('resStudentName').innerText = studentInfo.name;
  document.getElementById('resStudentMeta').innerText = `${studentInfo.school} • ${studentInfo.stuClass} (${activePacket.title})`;

  const showScore = !!activePacket.showScoreToStudent;
  const scoreSec = document.getElementById('resScoreSection');
  const checklistSec = document.getElementById('resChecklistSection');

  if (showScore) {
    if (scoreSec) scoreSec.classList.remove('hidden');
    if (checklistSec) checklistSec.classList.add('hidden');

    document.getElementById('resTotalScore').innerText = result.overallScaled100;
    document.getElementById('resMaxScore').innerText = `Skala 100 (Poin Mentah: ${result.totalScore} / ${result.maxScore})`;
    document.getElementById('resAnswered').innerText = result.answeredCount;
    document.getElementById('resCorrect').innerText = result.correctCount;
    document.getElementById('resDurationUsed').innerText = durationFormatted;

    const bdBox = document.getElementById('resSectionBreakdown');
    if (bdBox && result.subjectScaledList.length > 1) {
      const html = result.subjectScaledList.map(item => `
        <div class="res-bd-row">
          <span>Mapel: <strong>${item.subject}</strong></span>
          <strong>Nilai ${item.scaled100} <small class="muted-text">(${Math.round(item.earned * 100) / 100}/${item.max})</small></strong>
        </div>
      `).join('');
      bdBox.innerHTML = html;
      bdBox.classList.remove('hidden');
    } else if (bdBox) {
      bdBox.innerHTML = '';
      bdBox.classList.add('hidden');
    }
  } else {
    if (scoreSec) scoreSec.classList.add('hidden');
    if (checklistSec) checklistSec.classList.remove('hidden');

    const questions = activePacket.questions || [];
    const totalQ = questions.length;
    const emptyCount = totalQ - result.answeredCount;

    const summaryEl = document.getElementById('resChecklistSummary');
    if (summaryEl) {
      summaryEl.innerHTML = `
        <span>Terjawab: <strong>${result.answeredCount}/${totalQ}</strong></span>
        <span class="${emptyCount > 0 ? 'empty-warn' : ''}">Belum Terjawab: <strong>${emptyCount}</strong></span>
      `;
    }

    const listEl = document.getElementById('resQuestionChecklist');
    if (listEl) {
      listEl.innerHTML = questions.map((q, idx) => {
        const answered = isQuestionAnswered(idx);
        const subj = q.subject || 'Umum';
        return `
          <div class="res-q-check-item ${answered ? 'is-answered' : 'is-empty'}">
            <div class="res-q-left">
              <span class="res-q-num">No. ${idx + 1}</span>
              <span class="res-q-subj">${subj}</span>
            </div>
            <span class="res-q-status">${answered ? '✓ Terjawab' : '• Belum Terjawab'}</span>
          </div>
        `;
      }).join('');
    }
  }

  const subjectSummaryStr = result.subjectScaledList
    .map(s => `${s.subject}:${s.scaled100}`)
    .join(', ');

  lastResultPayload = {
    sessionId: examSessionId,
    timestamp: new Date().toLocaleString('id-ID'),
    packetTitle: activePacket.title,
    name: studentInfo.name,
    school: studentInfo.school,
    stuClass: studentInfo.stuClass,
    score: result.overallScaled100,
    maxScore: 100,
    rawPoints: `${result.totalScore}/${result.maxScore}`,
    correctCount: result.correctCount,
    hotsCorrect: result.hotsCorrectCount,
    hotsTotal: result.hotsTotalCount,
    hotsScore: result.hotsTotalCount > 0 ? `${result.hotsCorrectCount}/${result.hotsTotalCount}` : '-',
    durationSeconds: usedSeconds,
    durationFormatted: durationFormatted,
    subjectBreakdown: subjectSummaryStr,
    tabSwitches: tabSwitchCount,
    rawAnswers: result.rawAnswersString
  };

  // Simpan cadangan hasil di HP siswa sebelum kirim agar jika gagal/putus sinyal tetap aman
  savePendingSubmitLocally(lastResultPayload);

  // Sebar kiriman akhir 0–2.5 detik agar tidak menumpuk di detik yang sama saat timer habis serentak
  const initialSpreadMs = Math.floor(Math.random() * 2500);
  await new Promise(r => setTimeout(r, initialSpreadMs));

  const ok = await sendPayloadWithRetry(lastResultPayload, 5);
  if (ok) {
    savePendingSubmitLocally(null, lastResultPayload.sessionId);
    sendStudentSessionHeartbeat('COMPLETED');
  }
}

async function sendPayloadWithRetry(payload, maxRetries = 5) {
  const retryBtn = document.getElementById('btnRetrySync');
  if (retryBtn) retryBtn.classList.add('hidden');

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
      });
      savePendingSubmitLocally(null, payload.sessionId);
      return true;
    } catch (err) {
      if (attempt < maxRetries) {
        const expBackoff = Math.min(8000, 1000 * Math.pow(1.6, attempt - 1));
        const jitterMs = Math.floor(Math.random() * 2000);
        await new Promise(r => setTimeout(r, expBackoff + jitterMs));
      } else if (retryBtn) {
        retryBtn.classList.remove('hidden');
      }
    }
  }
  return false;
}

function retrySendToGoogleSheets() {
  if (lastResultPayload) sendPayloadWithRetry(lastResultPayload, 5);
}

function backToHome() {
  document.getElementById('resultScreen').classList.add('hidden');
  document.getElementById('homeScreen').classList.remove('hidden');
  backToIdentityStep();
}

// ==================== 4. PANEL ADMIN, LIVE CLOCK, KALENDER BESAR & LOG AKTIVITAS ====================
function startAdminLiveClock() {
  if (adminClockInterval) clearInterval(adminClockInterval);
  const updateClock = () => {
    const now = new Date();
    const clockEl = document.getElementById('adminLiveClock');
    const dateEl = document.getElementById('adminLiveDate');
    if (clockEl) {
      clockEl.innerText = now.toLocaleTimeString('id-ID', { hour12: false });
    }
    if (dateEl) {
      dateEl.innerText = now.toLocaleDateString('id-ID', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
      });
    }
  };
  updateClock();
  adminClockInterval = setInterval(updateClock, 1000);
}

function submitAdminAuth(e) {
  e.preventDefault();
  const pin = document.getElementById('adminPinInput').value.trim();
  if (btoa(pin) === ADMIN_MASTER_PIN) {
    switchPortalRole('student');
    openAdminPanel();
  } else {
    document.getElementById('adminPinError').classList.remove('hidden');
  }
}

function openAdminPanel() {
  document.getElementById('homeScreen').classList.add('hidden');
  document.getElementById('adminScreen').classList.remove('hidden');

  startAdminLiveClock();
  renderAdminSubjectChips();

  if (adminQuestions.length === 0) {
    addBulkQuestions(5);
  } else {
    renderAdminQuestions();
  }

  switchAdminTab('dashboard');
  refreshAllDashboardData();
  refreshIcons();
}

function exitAdminPanel() {
  if (adminClockInterval) clearInterval(adminClockInterval);
  document.getElementById('adminScreen').classList.add('hidden');
  document.getElementById('homeScreen').classList.remove('hidden');
  switchPortalRole('student');
}

async function fetchActiveStudentSessions() {
  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_active_sessions&t=${Date.now()}`);
    const data = await res.json();
    if (data && data.status === 'ok' && Array.isArray(data.sessions)) {
      allActiveSessions = data.sessions;
    } else {
      allActiveSessions = [];
    }
  } catch (_) {
    allActiveSessions = [];
  }
}

async function refreshAllDashboardData() {
  await Promise.all([
    loadAllAvailablePackets(),
    fetchRecapFromSheets(),
    fetchLockedStudents(),
    fetchActiveStudentSessions()
  ]);
  renderDashboardCalendar();
  renderDashboardActivityFeed();
  updateAdminDashboardStats();
}

async function refreshActivityLog() {
  const btn = document.getElementById('btnRefreshActivityLog');
  const oriHtml = btn ? btn.innerHTML : '';

  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Memuat...';
  }

  try {
    await refreshAllDashboardData();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = oriHtml || '<i data-lucide="refresh-cw"></i> Segarkan';
      refreshIcons();
    }
  }
}

function toggleAdminSoalFolder() {
  const submenu = document.getElementById('adminSoalSubmenu');
  const group = document.getElementById('adminSoalFolderGroup');
  if (!submenu || !group) return;

  const isCurrentlyHidden = submenu.classList.contains('hidden');
  if (isCurrentlyHidden) {
    submenu.classList.remove('hidden');
    group.classList.add('open');

    const activeTabBtn = document.querySelector('.admin-nav-item.active');
    const activeTabName = activeTabBtn ? activeTabBtn.dataset.tab : '';
    if (activeTabName !== 'settings' && activeTabName !== 'questions' && activeTabName !== 'publish') {
      switchAdminTab('settings');
    }
  } else {
    submenu.classList.add('hidden');
    group.classList.remove('open');
  }
  refreshIcons();
}

function switchAdminTab(tabName) {
  document.querySelectorAll('.admin-nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  const submenu = document.getElementById('adminSoalSubmenu');
  const group = document.getElementById('adminSoalFolderGroup');
  if (submenu && group && (tabName === 'settings' || tabName === 'questions' || tabName === 'publish')) {
    submenu.classList.remove('hidden');
    group.classList.add('open');
  }

  document.querySelectorAll('.admin-tab-pane').forEach(pane => {
    pane.classList.add('hidden');
  });

  const activePane = document.getElementById(`adminTab-${tabName}`);
  if (activePane) activePane.classList.remove('hidden');

  if (tabName === 'dashboard') {
    renderDashboardCalendar();
    renderDashboardActivityFeed();
  }
  if (tabName === 'recap' && allRecapRows.length === 0) {
    fetchRecapFromSheets();
  }
  if (tabName === 'monitoring') {
    syncProctorPinFromCloud();
    fetchLockedStudents();
  }

  updateAdminDashboardStats();
  refreshIcons();
}

function filterRecapByPassingGrade() {
  switchAdminTab('recap');
  const sortEl = document.getElementById('sortRecapBy');
  if (sortEl) sortEl.value = 'score_desc';
  applyRecapFilters();
}

function inspectDraftReadiness() {
  const incompleteIdx = adminQuestions.findIndex(q => {
    const hasContent = (q.text && q.text.trim() !== '') || (q.image && q.image.trim() !== '');
    const hasAnswer = Array.isArray(q.answer) && q.answer.length > 0;
    return !hasContent || !hasAnswer;
  });

  switchAdminTab('questions');
  if (incompleteIdx !== -1) {
    alert(`Butir Soal Nomor ${incompleteIdx + 1} belum memiliki teks/gambar soal atau kunci jawaban. Silakan lengkapi.`);
  }
}

function scrollToPublishedPackets() {
  const card = document.getElementById('adminActivePacketsCard');
  if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ==================== KALENDER SKALA BESAR + DOT WARNA + LEGENDA SAMPING ====================
function changeDashboardCalendarMonth(delta) {
  selectedCalDateKey = '';
  dashboardCalDate = new Date(dashboardCalDate.getFullYear(), dashboardCalDate.getMonth() + delta, 1);
  renderDashboardCalendar();
}

function resetDashboardCalendarToday() {
  selectedCalDateKey = '';
  dashboardCalDate = new Date();
  renderDashboardCalendar();
}

function selectCalendarDateFilter(dateKey) {
  selectedCalDateKey = selectedCalDateKey === dateKey ? '' : dateKey;
  renderDashboardCalendar();
}

function clearCalendarDateFilter() {
  selectedCalDateKey = '';
  renderDashboardCalendar();
}

function renderDashboardCalendar() {
  const grid = document.getElementById('dashboardCalendarGrid');
  const titleEl = document.getElementById('calMonthYearTitle');
  const legendListEl = document.getElementById('dashboardCalendarLegendList');
  const legendSubEl = document.getElementById('calLegendSubtitle');
  const resetFilterBtn = document.getElementById('btnResetCalDateFilter');
  if (!grid || !titleEl) return;

  const year = dashboardCalDate.getFullYear();
  const month = dashboardCalDate.getMonth();
  titleEl.innerText = dashboardCalDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });

  const firstDayOfMonth = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const daysInPrevMonth = new Date(year, month, 0).getDate();

  const today = new Date();
  const eventsByDate = {};
  const monthSessions = [];

  availablePackets.forEach((pkt, pktIdx) => {
    if (!pkt.startTime) return;
    const d = new Date(pkt.startTime);
    if (isNaN(d.getTime())) return;

    const color = SESSION_DOT_PALETTE[pktIdx % SESSION_DOT_PALETTE.length];
    const dateKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const startStr = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    let endStr = 'Selesai';
    if (pkt.endTime) {
      const dEnd = new Date(pkt.endTime);
      if (!isNaN(dEnd.getTime())) {
        endStr = dEnd.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
      }
    }

    const sessionObj = {
      dateKey,
      dayNumber: d.getDate(),
      dateLabel: d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }),
      timeRange: `${startStr} – ${endStr} WIB`,
      title: pkt.title || 'Paket Ujian',
      targetClass: pkt.targetClass || '-',
      token: pkt.token || '-',
      color
    };

    if (!eventsByDate[dateKey]) eventsByDate[dateKey] = [];
    eventsByDate[dateKey].push(sessionObj);

    if (d.getFullYear() === year && d.getMonth() === month) {
      monthSessions.push(sessionObj);
    }
  });

  let cellsHtml = '';
  const totalCells = 42;

  for (let i = 0; i < totalCells; i++) {
    let dayNum = 0;
    let isOther = false;
    let cellYear = year;
    let cellMonth = month;

    if (i < firstDayOfMonth) {
      dayNum = daysInPrevMonth - firstDayOfMonth + i + 1;
      isOther = true;
      cellMonth = month - 1;
      if (cellMonth < 0) { cellMonth = 11; cellYear--; }
    } else if (i >= firstDayOfMonth + daysInMonth) {
      dayNum = i - (firstDayOfMonth + daysInMonth) + 1;
      isOther = true;
      cellMonth = month + 1;
      if (cellMonth > 11) { cellMonth = 0; cellYear++; }
    } else {
      dayNum = i - firstDayOfMonth + 1;
    }

    const isToday = !isOther &&
      dayNum === today.getDate() &&
      month === today.getMonth() &&
      year === today.getFullYear();

    const dateKey = `${cellYear}-${cellMonth}-${dayNum}`;
    const isSelected = selectedCalDateKey === dateKey;
    const evs = eventsByDate[dateKey] || [];

    const dotsHtml = evs.length > 0
      ? `<div class="cal-dots-wrap">${evs.map(ev => `<span class="cal-session-dot" style="background:${ev.color};" title="${ev.title} (${ev.timeRange})"></span>`).join('')}</div>`
      : '';

    cellsHtml += `
      <div class="cal-day-cell ${isOther ? 'other-month' : ''} ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''}" onclick="selectCalendarDateFilter('${dateKey}')">
        <span class="cal-day-num">${dayNum}</span>
        ${dotsHtml}
      </div>
    `;
  }

  grid.innerHTML = cellsHtml;

  if (legendListEl) {
    monthSessions.sort((a, b) => a.dayNumber - b.dayNumber);
    const visibleSessions = selectedCalDateKey
      ? (eventsByDate[selectedCalDateKey] || [])
      : monthSessions;

    if (resetFilterBtn) {
      resetFilterBtn.classList.toggle('hidden', !selectedCalDateKey);
    }
    if (legendSubEl) {
      legendSubEl.innerText = selectedCalDateKey
        ? `Menampilkan sesi pada tanggal terpilih (${visibleSessions.length} sesi):`
        : `Total ${monthSessions.length} sesi terjadwal bulan ini:`;
    }

    if (visibleSessions.length === 0) {
      legendListEl.innerHTML = `<p class="muted-text" style="font-size:0.78rem; padding:8px 0;">Tidak ada sesi ujian terjadwal pada periode ini.</p>`;
    } else {
      legendListEl.innerHTML = visibleSessions.map(s => `
        <div class="cal-legend-item">
          <span class="cal-legend-swatch" style="background:${s.color};"></span>
          <div class="cal-legend-info">
            <strong>${s.title}</strong>
            <div class="cal-legend-meta">${s.dateLabel} • ${s.timeRange}</div>
            <div class="cal-legend-meta">Kelas ${s.targetClass} • Token: <strong>${s.token}</strong></div>
          </div>
        </div>
      `).join('');
    }
  }
}

// ==================== LOG AKTIVITAS PESERTA (MEMANJANG + SEDANG MENGERJAKAN) ====================
function getInProgressStudentsList() {
  const completedKeys = new Set(
    allRecapRows.map(r => `${(r.name || '').trim().toLowerCase()}|${(r.packetTitle || '').trim().toLowerCase()}`)
  );

  return allActiveSessions.filter(s => {
    const st = String(s.status || '').toUpperCase();
    if (st === 'COMPLETED') return false;
    const key = `${(s.studentName || '').trim().toLowerCase()}|${(s.packetTitle || '').trim().toLowerCase()}`;
    if (completedKeys.has(key)) return false;

    const updatedMs = Number(s.updatedAtMs) || 0;
    if (updatedMs > 0 && Date.now() - updatedMs > 3 * 60 * 60 * 1000) return false;
    return true;
  });
}

function renderDashboardActivityFeed() {
  const feedEl = document.getElementById('dashboardActivityFeed');
  if (!feedEl) return;

  const filterVal = document.getElementById('filterActivityStatus')?.value || 'ALL';
  const combined = [];

  getInProgressStudentsList().forEach(s => {
    const isLockedNow = String(s.status || '').toUpperCase() === 'LOCKED';
    combined.push({
      name: s.studentName || 'Peserta',
      meta: `${s.stuClass || '-'} • ${s.school || '-'}`,
      detail: `${s.packetTitle || 'Tryout'} • Progres ${s.answeredCount ?? 0}/${s.totalQuestions ?? 0} soal (Sisa ±${s.remainingMinutes ?? '-'}m)`,
      time: s.timestamp || 'Aktif sekarang',
      type: isLockedNow ? 'lock' : 'active',
      statusText: isLockedNow ? 'Layar Terkunci (Sesi Aktif)' : 'Sedang Mengerjakan'
    });
  });

  allLockedRows.slice(0, 12).forEach(l => {
    combined.push({
      name: l.studentName || 'Peserta',
      meta: `${l.stuClass || '-'} • ${l.school || '-'}`,
      detail: `${l.packetTitle || 'Tryout'} • Pelanggaran ${l.violations}x`,
      time: l.timestamp || '-',
      type: 'lock',
      statusText: l.lockStatus === 'LOCKED' ? 'Layar Terkunci' : 'Kunci Dibuka'
    });
  });

  allRecapRows.slice(0, 20).forEach(r => {
    combined.push({
      name: r.name || 'Peserta',
      meta: `${r.stuClass || '-'} • ${r.school || '-'}`,
      detail: `${r.packetTitle || 'Tryout'} • Nilai ${r.score} (${r.durationFormatted || '-'})`,
      time: r.timestamp || '-',
      type: 'done',
      statusText: 'Selesai Ujian'
    });
  });

  const filtered = filterVal === 'ALL'
    ? combined
    : combined.filter(item => item.type.toUpperCase() === filterVal);

  if (filtered.length === 0) {
    feedEl.innerHTML = `<p class="muted-text" style="text-align:center; padding:24px;">Belum ada aktivitas peserta pada kategori ini.</p>`;
    return;
  }

  feedEl.innerHTML = filtered.slice(0, 30).map(item => {
    const initial = (item.name || 'P').charAt(0).toUpperCase();
    let badgeClass = 'activity-badge-done';
    let badgeIcon = '✓';
    if (item.type === 'active') {
      badgeClass = 'activity-badge-active';
      badgeIcon = '●';
    } else if (item.type === 'lock') {
      badgeClass = 'activity-badge-lock';
      badgeIcon = '⚠';
    }

    return `
      <div class="activity-item-row">
        <div class="activity-left-group">
          <div class="activity-avatar">${initial}</div>
          <div class="activity-content">
            <div class="activity-top-line">
              <strong>${item.name}</strong>
              <span class="muted-text" style="font-size:0.73rem;">(${item.meta})</span>
            </div>
            <div class="muted-text" style="font-size:0.77rem;">${item.detail}</div>
          </div>
        </div>
        <div class="activity-right-status">
          <span class="${badgeClass}">${badgeIcon} ${item.statusText}</span>
          <span class="activity-time">${item.time}</span>
        </div>
      </div>
    `;
  }).join('');
}

// ==================== AKSI PAKET TERPUBLIKASI: PREVIEW, REVISI, DOWNLOAD & DELETE ====================
async function resolveFullPacketByIndex(pktIndex) {
  const pkt = availablePackets[pktIndex];
  if (!pkt) return null;

  if (Array.isArray(pkt.questions) && pkt.questions.length > 0) {
    return pkt;
  }

  if (pkt.file) {
    const res = await fetch(`paket/${pkt.file}?t=${Date.now()}`);
    if (res.ok) {
      return await res.json();
    }
  }
  return pkt;
}

async function previewPublishedPacket(pktIndex, startIdx = 0) {
  try {
    const fullPacket = await resolveFullPacketByIndex(pktIndex);
    if (!fullPacket) return;

    const questions = Array.isArray(fullPacket.questions) ? fullPacket.questions : [];
    if (questions.length === 0) {
      alert(`Paket "${fullPacket.title || 'Paket Ujian'}" belum memiliki data soal yang dapat dipratinjau.`);
      return;
    }

    openAdminQuestionPreview(startIdx, {
      questions,
      title: fullPacket.title || 'Paket Ujian'
    });
  } catch (_) {
    alert('Gagal memuat soal paket untuk dipratinjau.');
  }
}

function loadPacketIntoAdminEditor(data) {
  document.getElementById('admTitle').value = data.title || '';
  document.getElementById('admTargetClass').value = ALLOWED_CLASSES.includes(data.targetClass) ? data.targetClass : '6 SD';
  document.getElementById('admStartTime').value = data.startTime || '';
  document.getElementById('admEndTime').value = data.endTime || '';
  const safeDuration = getDisplayPacketDurationMinutes(data);
  document.getElementById('admDuration').value = safeDuration;
  document.getElementById('admOptionCount').value = data.optionCount || 4;
  document.getElementById('admToken').value = data.token || 'TRYOUT6A';
  document.getElementById('admMcmaRule').value = data.mcmaRule || 'all_or_nothing';

  const showScoreEl = document.getElementById('admShowScoreToStudent');
  if (showScoreEl) {
    showScoreEl.value = data.showScoreToStudent ? 'true' : 'false';
  }

  adminSubjects = (data.subjects && data.subjects.length) ? [...data.subjects] : ['Umum'];
  renderAdminSubjectChips();

  const fallbackOptCount = parseInt(data.optionCount, 10) || 4;

  adminQuestions = (data.questions || []).map(q => {
    const rawCount = parseInt(q.optionCount, 10)
      || (Array.isArray(q.options) && q.options.length ? q.options.length : fallbackOptCount);
    const qOptCount = Math.max(2, Math.min(OPTION_LETTERS.length, rawCount));
    const paddedOptions = Array.isArray(q.options) ? [...q.options] : [];
    while (paddedOptions.length < OPTION_LETTERS.length) paddedOptions.push('');

    return {
      type: q.type || 'single',
      subject: q.subject || adminSubjects[0],
      isHots: !!q.isHots,
      text: q.text || '',
      image: q.image || '',
      optionCount: qOptCount,
      options: paddedOptions,
      categories: q.categories || ['Benar', 'Salah'],
      statements: q.statements || ['', '', ''],
      answer: q.answer || (q.type === 'category' ? ['Benar', 'Benar', 'Benar'] : ['A']),
      points: q.points || 2.5
    };
  });

  renderAdminQuestions();
}

async function revisePublishedPacket(pktIndex) {
  try {
    const fullPacket = await resolveFullPacketByIndex(pktIndex);
    if (!fullPacket) return;

    loadPacketIntoAdminEditor(fullPacket);
    switchAdminTab('settings');
    alert(`Paket "${fullPacket.title}" berhasil dimuat ke editor untuk direvisi. Setelah selesai mengedit, publikasikan kembali dengan token yang sama untuk memperbarui paket.`);
  } catch (_) {
    alert('Gagal memuat isi soal paket untuk direvisi.');
  }
}

async function downloadPublishedPacket(pktIndex) {
  try {
    const fullPacket = await resolveFullPacketByIndex(pktIndex);
    if (!fullPacket) return;

    const cleanCopy = { ...fullPacket };
    delete cleanCopy.source;

    const slug = (cleanCopy.title || 'paket-tryout')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');

    const blob = new Blob([JSON.stringify(cleanCopy, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug || 'paket-tryout'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (_) {
    alert('Gagal mengunduh file JSON paket.');
  }
}

async function deletePublishedPacket(pktIndex) {
  const pkt = availablePackets[pktIndex];
  if (!pkt) return;

  const pktTitle = pkt.title || 'Paket Ujian';
  const pktToken = (pkt.token || '').trim().toUpperCase();
  const pktFile = pkt.file || '';

  if (!confirm(`Yakin ingin menghapus paket soal "${pktTitle}"${pktToken ? ` (Token: ${pktToken})` : ''}?`)) {
    return;
  }

  availablePackets.splice(pktIndex, 1);
  renderDashboardCalendar();
  updateAdminDashboardStats();

  try {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'delete_packet',
        packetTitle: pktTitle,
        token: pktToken,
        fileName: pktFile
      })
    });
  } catch (_) {}
}

// ==================== PENGATURAN PAKET & EDITOR SOAL ====================
function renderAdminSubjectChips() {
  const container = document.getElementById('adminSubjectsList');
  if (!container) return;

  container.innerHTML = adminSubjects.map((sub, idx) => `
    <span class="subject-chip">
      ${sub}
      ${adminSubjects.length > 1 ? `<button type="button" onclick="removeAdminSubjectSection(${idx})" title="Hapus Mapel">✕</button>` : ''}
    </span>
  `).join('');
}

function addAdminSubjectSection() {
  const name = prompt('Masukkan nama Section Mata Pelajaran (contoh: Matematika, Bahasa Indonesia, IPA):');
  if (!name || !name.trim()) return;
  const clean = name.trim();
  if (!adminSubjects.includes(clean)) {
    adminSubjects.push(clean);
    renderAdminSubjectChips();
    renderAdminQuestions();
  }
}

function removeAdminSubjectSection(idx) {
  if (adminSubjects.length <= 1) return;
  adminSubjects.splice(idx, 1);
  renderAdminSubjectChips();
  renderAdminQuestions();
}

function updateAdminDashboardStats() {
  const qCount = adminQuestions.length;
  const hotsCount = adminQuestions.filter(q => q.isHots).length;
  const title = (document.getElementById('admTitle')?.value || '').trim() || 'Paket Tryout LBB';
  const targetClass = document.getElementById('admTargetClass')?.value || '6 SD';
  const rawDuration = parseInt(document.getElementById('admDuration')?.value) || 60;
  const token = (document.getElementById('admToken')?.value || '').trim().toUpperCase() || 'TRYOUT6A';
  const startStr = document.getElementById('admStartTime')?.value || '';
  const endStr = document.getElementById('admEndTime')?.value || '';
  const displayDuration = getDisplayPacketDurationMinutes({
    duration: rawDuration,
    startTime: startStr,
    endTime: endStr
  });

  const sideBadge = document.getElementById('sideQCountBadge');
  const sideRecapBadge = document.getElementById('sideRecapCountBadge');
  if (sideBadge) sideBadge.innerText = qCount;
  if (sideRecapBadge) sideRecapBadge.innerText = allRecapRows.length;

  const activeLocksCount = allLockedRows.filter(item => item.lockStatus === 'LOCKED').length;
  const dashLocked = document.getElementById('dashMetricLocked');
  const dashLockedSub = document.getElementById('dashMetricLockedSub');
  if (dashLocked) dashLocked.innerText = activeLocksCount;
  if (dashLockedSub) {
    dashLockedSub.innerText = activeLocksCount > 0
      ? `${activeLocksCount} peserta menunggu buka kunci`
      : 'Semua peserta aman';
  }

  const activeStudentsCount = getInProgressStudentsList().length;
  const dashInProg = document.getElementById('dashMetricInProgress');
  const dashInProgSub = document.getElementById('dashMetricInProgressSub');
  if (dashInProg) dashInProg.innerText = activeStudentsCount;
  if (dashInProgSub) {
    dashInProgSub.innerText = activeStudentsCount > 0
      ? 'Aktif mengerjakan di ruang CBT'
      : 'Tidak ada sesi berlangsung';
  }

  const dashCompleted = document.getElementById('dashMetricCompleted');
  const dashCompletedSub = document.getElementById('dashMetricCompletedSub');
  if (dashCompleted) dashCompleted.innerText = allRecapRows.length;
  if (dashCompletedSub) {
    const validDurs = allRecapRows.map(r => Number(r.durationSeconds)).filter(sec => sec > 0 && sec < 999999);
    if (validDurs.length > 0) {
      const avgSec = Math.round(validDurs.reduce((a, b) => a + b, 0) / validDurs.length);
      dashCompletedSub.innerText = `Rata-rata durasi: ${formatDurationSeconds(avgSec)}`;
    } else {
      dashCompletedSub.innerText = 'Rata-rata durasi: -';
    }
  }

  const dashPassRate = document.getElementById('dashMetricPassRate');
  const dashAvgSub = document.getElementById('dashMetricAvgSub');
  if (allRecapRows.length > 0) {
    const passedCount = allRecapRows.filter(r => (Number(r.score) || 0) >= 75).length;
    const passPct = Math.round((passedCount / allRecapRows.length) * 100);
    const avgVal = (allRecapRows.reduce((s, r) => s + (Number(r.score) || 0), 0) / allRecapRows.length).toFixed(1);
    if (dashPassRate) dashPassRate.innerText = `${passPct}%`;
    if (dashAvgSub) dashAvgSub.innerText = `${passedCount}/${allRecapRows.length} tuntas • Rata-rata ${avgVal}`;
  } else {
    if (dashPassRate) dashPassRate.innerText = '0%';
    if (dashAvgSub) dashAvgSub.innerText = 'Rata-rata skor: 0';
  }

  const dashReadiness = document.getElementById('dashDraftReadiness');
  const dashReadinessSub = document.getElementById('dashDraftReadinessSub');
  if (qCount > 0) {
    const readyCount = adminQuestions.filter(q => {
      const hasBody = (q.text && q.text.trim() !== '') || (q.image && q.image.trim() !== '');
      const hasKey = Array.isArray(q.answer) && q.answer.length > 0;
      return hasBody && hasKey;
    }).length;
    const readyPct = Math.round((readyCount / qCount) * 100);
    if (dashReadiness) dashReadiness.innerText = `${readyPct}%`;
    if (dashReadinessSub) dashReadinessSub.innerText = `${readyCount}/${qCount} siap • ${hotsCount} soal HOTS`;
  } else {
    if (dashReadiness) dashReadiness.innerText = '0%';
    if (dashReadinessSub) dashReadinessSub.innerText = 'Belum ada butir soal';
  }

  const liveTokens = availablePackets.filter(p => isPacketScheduledNow(p).active).length;
  const dashLiveTokens = document.getElementById('dashLiveTokensCount');
  const dashLiveTokensSub = document.getElementById('dashLiveTokensSub');
  if (dashLiveTokens) dashLiveTokens.innerText = liveTokens;
  if (dashLiveTokensSub) dashLiveTokensSub.innerText = `dari ${availablePackets.length} paket terpasang`;

  const pubTitle = document.getElementById('pubPreviewTitle');
  const pubMeta = document.getElementById('pubPreviewMeta');
  const pubSched = document.getElementById('pubPreviewSchedule');

  if (pubTitle) pubTitle.innerText = title;
  if (pubMeta) pubMeta.innerText = `Kelas ${targetClass} • ${qCount} Soal (${hotsCount} HOTS) • ${formatPacketDurationLabel(displayDuration)} • Token: ${token}`;
  if (pubSched) {
    pubSched.innerText = (startStr || endStr)
      ? `Jadwal Tayang: ${startStr.replace('T', ' ') || 'Sekarang'} s/d ${endStr.replace('T', ' ') || 'Seterusnya'} WIB`
      : 'Jadwal Tayang: Langsung aktif tanpa batas waktu';
  }

  const listEl = document.getElementById('dashActivePacketsList');
  if (listEl) {
    if (!availablePackets || availablePackets.length === 0) {
      listEl.innerHTML = `<p class="muted-text">Belum ada paket terpublikasi.</p>`;
    } else {
      listEl.innerHTML = availablePackets.map((p, idx) => {
        const qLen = p.questionCount || (p.questions ? p.questions.length : 0);
        const pDurLabel = formatPacketDurationLabel(getDisplayPacketDurationMinutes(p));
        return `
          <div class="dash-packet-row">
            <div class="dash-packet-info">
              <strong>${p.title}</strong>
              <div class="muted-text">Token: <strong>${p.token || '-'}</strong> → Kelas ${p.targetClass || '6 SD'}</div>
            </div>
            <div class="dash-packet-actions" style="display:inline-flex; align-items:center; gap:6px;">
              <span class="tag-mini">${qLen} Soal • ${pDurLabel}</span>
              <button type="button" class="btn-packet-action" onclick="previewPublishedPacket(${idx})" title="Preview Soal Paket" aria-label="Preview Soal Paket" style="padding:6px 8px; display:inline-flex; align-items:center; justify-content:center;">
                <i data-lucide="eye" style="width:15px; height:15px;"></i>
              </button>
              <button type="button" class="btn-packet-action" onclick="revisePublishedPacket(${idx})" title="Revisi Paket" aria-label="Revisi Paket" style="padding:6px 8px; display:inline-flex; align-items:center; justify-content:center;">
                <i data-lucide="pencil" style="width:15px; height:15px;"></i>
              </button>
              <button type="button" class="btn-packet-action" onclick="downloadPublishedPacket(${idx})" title="Download JSON" aria-label="Download JSON" style="padding:6px 8px; display:inline-flex; align-items:center; justify-content:center;">
                <i data-lucide="download" style="width:15px; height:15px;"></i>
              </button>
              <button type="button" class="btn-packet-action" onclick="deletePublishedPacket(${idx})" title="Hapus Paket Soal" aria-label="Hapus Paket Soal" style="padding:6px 8px; display:inline-flex; align-items:center; justify-content:center; color:#dc2626; border-color:#fecaca;">
                <i data-lucide="trash-2" style="width:15px; height:15px;"></i>
              </button>
            </div>
          </div>
        `;
      }).join('');
      refreshIcons();
    }
  }
}

function generateRandomToken() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let token = '';
  for (let i = 0; i < 6; i++) {
    token += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  document.getElementById('admToken').value = token;
  updateAdminDashboardStats();
}

function getQuestionOptionCount(q) {
  const fallback = parseInt(document.getElementById('admOptionCount')?.value, 10) || 4;
  const raw = parseInt(q?.optionCount, 10);
  const count = !isNaN(raw)
    ? raw
    : ((Array.isArray(q?.options) && q.options.length) ? q.options.length : fallback);
  return Math.max(2, Math.min(OPTION_LETTERS.length, count));
}

function adjustQuestionOptionCount(qIdx, delta) {
  const q = adminQuestions[qIdx];
  if (!q) return;

  const currentCount = getQuestionOptionCount(q);
  const nextCount = Math.max(2, Math.min(OPTION_LETTERS.length, currentCount + delta));
  if (nextCount === currentCount) return;

  q.optionCount = nextCount;
  if (!Array.isArray(q.options)) q.options = [];
  while (q.options.length < nextCount) q.options.push('');

  const allowedLetters = OPTION_LETTERS.slice(0, nextCount);
  if (q.type === 'single' || q.type === 'mcma') {
    q.answer = (q.answer || []).filter(l => allowedLetters.includes(l));
    if (q.type === 'single' && q.answer.length === 0) {
      q.answer = [allowedLetters[0]];
    }
  }

  renderAdminQuestions();
}

function createEmptyQuestion() {
  const lastQuestion = adminQuestions.length > 0 ? adminQuestions[adminQuestions.length - 1] : null;
  const inheritedSubject = lastQuestion ? lastQuestion.subject : (adminSubjects[0] || 'Umum');
  const defaultOptCount = parseInt(document.getElementById('admOptionCount')?.value, 10) || 4;

  return {
    type: 'single',
    subject: inheritedSubject,
    isHots: false,
    text: '',
    image: '',
    optionCount: defaultOptCount,
    options: new Array(OPTION_LETTERS.length).fill(''),
    categories: ['Benar', 'Salah'],
    statements: ['', '', ''],
    answer: ['A'],
    points: 2.5
  };
}

function addSingleQuestion() {
  adminQuestions.push(createEmptyQuestion());
  renderAdminQuestions();
}

function addBulkQuestions(count) {
  for (let i = 0; i < count; i++) {
    adminQuestions.push(createEmptyQuestion());
  }
  renderAdminQuestions();
}

function deleteAdminQuestion(idx) {
  adminQuestions.splice(idx, 1);
  if (adminPreviewIndex >= adminQuestions.length) {
    adminPreviewIndex = Math.max(0, adminQuestions.length - 1);
  }
  renderAdminQuestions();
}

function toggleAdminQuestionHots(idx) {
  adminQuestions[idx].isHots = !adminQuestions[idx].isHots;
  renderAdminQuestions();
}

function removeAdminQuestionImage(idx) {
  if (!adminQuestions[idx]) return;
  adminQuestions[idx].image = '';
  renderAdminQuestions();
}

function renderAdminQuestions() {
  const container = document.getElementById('adminQuestionsContainer');

  document.getElementById('admTotalQCount').innerText = adminQuestions.length;
  updateAdminDashboardStats();
  container.innerHTML = '';

  adminQuestions.forEach((q, idx) => {
    const item = document.createElement('div');
    item.className = 'admin-q-item';

    const activeSub = q.subject || adminSubjects[0] || 'Umum';
    const subjectListForSelect = adminSubjects.includes(activeSub) ? adminSubjects : [activeSub, ...adminSubjects];
    const subjectOptionsHtml = subjectListForSelect.map(sub =>
      `<option value="${sub}" ${activeSub === sub ? 'selected' : ''}>${sub}</option>`
    ).join('');

    let answerSectionHtml = '';

    if (q.type === 'category') {
      const cats = (q.categories && q.categories.length) ? q.categories : ['Benar', 'Salah'];
      const stmts = (q.statements && q.statements.length) ? q.statements : ['', '', ''];

      const stmtRowsHtml = stmts.map((st, sIdx) => {
        const chosenKey = q.answer[sIdx] || cats[0];
        const catButtons = cats.map(c => {
          const isAct = chosenKey === c ? 'active' : '';
          return `<button type="button" class="cat-key-chip ${isAct}" onclick="setAdminCategoryKey(${idx}, ${sIdx}, '${c.replace(/'/g, "\\'")}')">${c}</button>`;
        }).join('');

        return `
          <div class="admin-cat-row">
            <input type="text" placeholder="Pernyataan ${sIdx + 1}..."
              value="${st.replace(/"/g, '&quot;')}"
              onchange="adminQuestions[${idx}].statements[${sIdx}] = this.value" />
            <div class="admin-cat-keys">${catButtons}</div>
            ${stmts.length > 1 ? `<button type="button" class="btn-del-q" onclick="removeAdminStatement(${idx}, ${sIdx})" title="Hapus Baris">✕</button>` : ''}
          </div>
        `;
      }).join('');

      answerSectionHtml = `
        <div class="form-group">
          <label>Label Kategori Kolom (Pisahkan dengan koma, contoh: Benar, Salah)</label>
          <input type="text" value="${cats.join(', ')}" onchange="updateAdminCategories(${idx}, this.value)" />
        </div>
        <div class="form-group" style="margin-bottom:0;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <label style="margin-bottom:0;">Daftar Pernyataan & Kunci Jawaban</label>
            <button type="button" class="btn-outline-sm" onclick="addAdminStatement(${idx})">+ Baris Pernyataan</button>
          </div>
          ${stmtRowsHtml}
        </div>
      `;
    } else {
      const qOptCount = getQuestionOptionCount(q);
      const qLetters = OPTION_LETTERS.slice(0, qOptCount);

      const keysHtml = qLetters.map(l => {
        const isAct = q.answer.includes(l) ? 'active' : '';
        return `<button type="button" class="key-chip ${isAct}" onclick="toggleAdminAnswerKey(${idx}, '${l}')">${l}</button>`;
      }).join('');

      const optInputsHtml = qLetters.map((l, optIdx) => `
        <input type="text" placeholder="Teks opsi ${l} (opsional jika soal cetak)"
          value="${(q.options && q.options[optIdx] ? q.options[optIdx] : '').replace(/"/g, '&quot;')}"
          onchange="adminQuestions[${idx}].options[${optIdx}] = this.value"
          style="margin-top:6px;" />
      `).join('');

      answerSectionHtml = `
        <div class="form-group">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <label style="margin-bottom:0;">Teks Pilihan Jawaban (Opsional)</label>
            <span class="muted-text" style="font-size:0.78rem;">${qOptCount} Opsi (${qLetters[0]} – ${qLetters[qLetters.length - 1]})</span>
          </div>
          ${optInputsHtml}
        </div>

        <div class="form-group" style="margin-bottom:0;">
          <label>Kunci Jawaban Benar ${q.type === 'mcma' ? '(Bisa klik lebih dari 1 huruf)' : ''}</label>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <div class="admin-key-selector">${keysHtml}</div>
            <div style="display:inline-flex; align-items:center; gap:4px;">
              <button type="button" class="btn-outline-sm" onclick="adjustQuestionOptionCount(${idx}, -1)" ${qOptCount <= 2 ? 'disabled' : ''} title="Kurangi 1 opsi jawaban" style="min-width:32px; font-weight:700;">−</button>
              <button type="button" class="btn-outline-sm" onclick="adjustQuestionOptionCount(${idx}, 1)" ${qOptCount >= OPTION_LETTERS.length ? 'disabled' : ''} title="Tambah 1 opsi jawaban" style="min-width:32px; font-weight:700;">+</button>
            </div>
          </div>
        </div>
      `;
    }

    item.innerHTML = `
      <div class="admin-q-item-top">
        <strong>Nomor ${idx + 1}</strong>
        <div style="display:inline-flex; align-items:center; gap:6px;">
          <button type="button" class="btn-outline-sm" onclick="openAdminQuestionPreview(${idx})" title="Preview Nomor ${idx + 1}">
            <i data-lucide="eye" style="width:14px; height:14px;"></i> Preview
          </button>
          <button type="button" class="btn-del-q" onclick="deleteAdminQuestion(${idx})">Hapus Nomor</button>
        </div>
      </div>

      <div class="form-row-4">
        <div class="form-group">
          <label>Section Mata Pelajaran</label>
          <select onchange="adminQuestions[${idx}].subject = this.value">
            ${subjectOptionsHtml}
          </select>
        </div>
        <div class="form-group">
          <label>Tipe Soal</label>
          <select onchange="changeAdminQType(${idx}, this.value)">
            <option value="single" ${q.type === 'single' ? 'selected' : ''}>Pilihan Ganda (1 Jawaban)</option>
            <option value="mcma" ${q.type === 'mcma' ? 'selected' : ''}>MCMA (Jawaban Ganda)</option>
            <option value="category" ${q.type === 'category' ? 'selected' : ''}>Pilihan Kategori (Tabel Benar/Salah)</option>
          </select>
        </div>
        <div class="form-group">
          <label>Bobot Poin</label>
          <input type="number" step="0.5" value="${q.points}" onchange="adminQuestions[${idx}].points = parseFloat(this.value) || 1" />
        </div>
        <div class="form-group">
          <label>Level Soal</label>
          <button
            type="button"
            class="btn-hots-field ${q.isHots ? 'active' : ''}"
            aria-pressed="${q.isHots ? 'true' : 'false'}"
            onclick="toggleAdminQuestionHots(${idx})"
          >
            <span class="hots-check-box">${q.isHots ? '✓' : ''}</span>
            <span>Soal HOTS</span>
          </button>
        </div>
      </div>

      <div class="form-group">
        <label>Teks Soal / Pengantar (Opsional jika pakai lembar cetak PDF)</label>
        <textarea rows="2" placeholder="Ketik teks soal atau kosongkan..." onchange="adminQuestions[${idx}].text = this.value; updateAdminDashboardStats();">${q.text || ''}</textarea>
      </div>

      <div class="form-group">
        <label>Gambar Soal (Jika Ada — Otomatis Dikompresi Ringan)</label>
        <input type="file" accept="image/*" onchange="handleAdminImageUpload(event, ${idx})" />
        ${q.image ? `
          <div style="margin-top:10px; width:100%; display:flex; flex-direction:column; align-items:flex-start; gap:8px;">
            <div style="width:100%; max-width:100%; background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:10px; box-sizing:border-box; display:flex; justify-content:center; align-items:center;">
              <img src="${q.image}" class="adm-img-preview" style="display:block; max-width:100%; max-height:300px; width:auto; height:auto; object-fit:contain; border-radius:6px;" />
            </div>
            <button type="button" class="btn-del-q" onclick="removeAdminQuestionImage(${idx})">Hapus Gambar</button>
          </div>
        ` : ''}
      </div>

      ${answerSectionHtml}
    `;
    container.appendChild(item);
  });

  refreshIcons();
}

// ==================== PREVIEW SOAL ADMIN (DRAFT & PAKET TERPUBLIKASI) ====================
function getActivePreviewQuestions() {
  if (Array.isArray(previewQuestionsSource) && previewQuestionsSource.length > 0) {
    return previewQuestionsSource;
  }
  return Array.isArray(adminQuestions) ? adminQuestions : [];
}

function closeAdminQuestionPreview() {
  previewQuestionsSource = [];
  previewSourceTitle = '';
  closeModal('adminQuestionPreviewModal');
}

function openAdminQuestionPreview(startIdx = 0, customSource = undefined) {
  if (customSource && Array.isArray(customSource.questions)) {
    previewQuestionsSource = customSource.questions;
    previewSourceTitle = customSource.title || '';
  }

  const qList = getActivePreviewQuestions();
  if (!Array.isArray(qList) || qList.length === 0) {
    alert('Belum ada soal untuk dipratinjau. Tambahkan minimal 1 soal terlebih dahulu.');
    return;
  }

  const safeIdx = Math.max(0, Math.min(qList.length - 1, parseInt(startIdx, 10) || 0));
  adminPreviewIndex = safeIdx;

  const modal = document.getElementById('adminQuestionPreviewModal');
  if (modal) {
    modal.classList.remove('hidden');
  }

  renderAdminQuestionPreview();
}

function selectAdminPreviewNumber(idx) {
  const qList = getActivePreviewQuestions();
  if (!Array.isArray(qList) || qList.length === 0) return;
  adminPreviewIndex = Math.max(0, Math.min(qList.length - 1, parseInt(idx, 10) || 0));
  renderAdminQuestionPreview();
}

function navigateAdminPreview(delta) {
  const qList = getActivePreviewQuestions();
  if (!Array.isArray(qList) || qList.length === 0) return;
  const nextIdx = adminPreviewIndex + delta;
  if (nextIdx >= 0 && nextIdx < qList.length) {
    adminPreviewIndex = nextIdx;
    renderAdminQuestionPreview();
  }
}

function renderAdminQuestionPreview() {
  const qList = getActivePreviewQuestions();
  if (!Array.isArray(qList) || qList.length === 0) return;

  const safeIdx = Math.max(0, Math.min(qList.length - 1, adminPreviewIndex));
  adminPreviewIndex = safeIdx;
  const q = qList[safeIdx];

  const titleEl = document.getElementById('previewModalPacketTitle');
  if (titleEl) {
    titleEl.innerText = previewSourceTitle ? `Preview: ${previewSourceTitle}` : 'Preview Soal Admin';
  }

  const numBadge = document.getElementById('previewQNumBadge');
  if (numBadge) {
    const prefix = previewSourceTitle ? `${previewSourceTitle} • ` : '';
    numBadge.innerText = `${prefix}Soal No. ${safeIdx + 1} dari ${qList.length}`;
  }

  const subjBadge = document.getElementById('previewQSubjectBadge');
  if (subjBadge) {
    if (q.subject) {
      subjBadge.innerText = q.subject;
      subjBadge.classList.remove('hidden');
    } else {
      subjBadge.classList.add('hidden');
    }
  }

  const hotsBadge = document.getElementById('previewQHotsBadge');
  if (hotsBadge) {
    hotsBadge.classList.toggle('hidden', !q.isHots);
  }

  const ptsBadge = document.getElementById('previewQPointsBadge');
  if (ptsBadge) {
    ptsBadge.innerText = `Bobot: ${q.points ?? 2.5}`;
  }

  const typeBadge = document.getElementById('previewQTypeBadge');
  if (typeBadge) {
    typeBadge.innerText =
      q.type === 'mcma'
        ? 'Pilihan Ganda Kompleks'
        : q.type === 'category'
          ? 'Pilihan Kategori'
          : 'Pilihan Ganda';
  }

  const imgBox = document.getElementById('previewQImageBox');
  const imgEl = document.getElementById('previewQImage');
  if (imgBox && imgEl) {
    if (q.image) {
      imgEl.src = q.image;
      imgBox.classList.remove('hidden');
    } else {
      imgEl.src = '';
      imgBox.classList.add('hidden');
    }
  }

  const textEl = document.getElementById('previewQText');
  if (textEl) {
    textEl.innerText = (q.text && q.text.trim()) ? q.text : '(Tidak ada teks soal)';
  }

  const bodyEl = document.getElementById('previewQBody');
  const ansArr = Array.isArray(q.answer) ? q.answer : [];

  if (bodyEl) {
    if (q.type === 'category') {
      const cats = Array.isArray(q.categories) && q.categories.length ? q.categories : ['Benar', 'Salah'];
      const stmts = Array.isArray(q.statements) ? q.statements : [];
      bodyEl.innerHTML = `
        <div class="cat-table-wrap">
          <table class="cat-table">
            <thead>
              <tr>
                <th>Pernyataan</th>
                ${cats.map(c => `<th>${c}</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${stmts.map((st, sIdx) => `
                <tr>
                  <td>${st || `Pernyataan ${sIdx + 1}`}</td>
                  ${cats.map(c => `
                    <td class="cat-choice-cell">
                      <span class="cat-radio-btn ${ansArr[sIdx] === c ? 'selected' : ''}"></span>
                    </td>
                  `).join('')}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    } else {
      const optCount = typeof getQuestionOptionCount === 'function'
        ? getQuestionOptionCount(q)
        : (Array.isArray(q.options) && q.options.length ? q.options.length : 4);
      const letters = OPTION_LETTERS.slice(0, optCount);

      bodyEl.innerHTML = letters.map((letter, lIdx) => {
        const optText = (q.options && q.options[lIdx]) ? q.options[lIdx] : `Pilihan ${letter}`;
        const isKey = ansArr.includes(letter);
        return `
          <div class="option-item ${isKey ? 'selected' : ''}" style="cursor:default;">
            <span class="opt-letter">${letter}</span>
            <span class="opt-text">${optText}</span>
          </div>
        `;
      }).join('');
    }
  }

  const keyTextEl = document.getElementById('previewQAnswerKeyText');
  if (keyTextEl) {
    keyTextEl.innerText = ansArr.length > 0 ? ansArr.join(', ') : '-';
  }

  const prevBtn = document.getElementById('btnPreviewPrevQ');
  const nextBtn = document.getElementById('btnPreviewNextQ');
  if (prevBtn) prevBtn.disabled = safeIdx === 0;
  if (nextBtn) nextBtn.disabled = safeIdx >= qList.length - 1;

  const gridEl = document.getElementById('adminPreviewNumberGrid');
  if (gridEl) {
    gridEl.innerHTML = qList.map((_, idx) => {
      const classes = ['num-btn'];
      if (idx === safeIdx) classes.push('current');
      return `
        <button type="button" class="${classes.join(' ')}" onclick="selectAdminPreviewNumber(${idx})">
          ${idx + 1}
        </button>
      `;
    }).join('');
  }

  refreshIcons();
}

function changeAdminQType(idx, newType) {
  const q = adminQuestions[idx];
  q.type = newType;

  if (newType === 'category') {
    if (!q.categories || q.categories.length < 2) q.categories = ['Benar', 'Salah'];
    if (!q.statements || q.statements.length === 0) q.statements = ['', '', ''];
    q.answer = q.statements.map((_, i) => (q.answer[i] && q.categories.includes(q.answer[i])) ? q.answer[i] : q.categories[0]);
  } else if (newType === 'single') {
    const qOptCount = getQuestionOptionCount(q);
    const qLetters = OPTION_LETTERS.slice(0, qOptCount);
    if (!qLetters.includes(q.answer[0])) q.answer = [qLetters[0]];
    else q.answer = [q.answer[0]];
  } else if (newType === 'mcma') {
    const qOptCount = getQuestionOptionCount(q);
    const qLetters = OPTION_LETTERS.slice(0, qOptCount);
    q.answer = (q.answer || []).filter(l => qLetters.includes(l));
    if (!q.answer.length) q.answer = [qLetters[0]];
  }
  renderAdminQuestions();
}

function updateAdminCategories(idx, rawValue) {
  const parsed = rawValue.split(',').map(s => s.trim()).filter(Boolean);
  if (parsed.length < 2) {
    alert('Minimal harus ada 2 kategori (contoh: Benar, Salah).');
    renderAdminQuestions();
    return;
  }
  const q = adminQuestions[idx];
  q.categories = parsed;
  q.answer = q.statements.map((_, sIdx) => parsed.includes(q.answer[sIdx]) ? q.answer[sIdx] : parsed[0]);
  renderAdminQuestions();
}

function addAdminStatement(idx) {
  const q = adminQuestions[idx];
  q.statements.push('');
  q.answer.push(q.categories[0] || 'Benar');
  renderAdminQuestions();
}

function removeAdminStatement(idx, sIdx) {
  const q = adminQuestions[idx];
  if (q.statements.length <= 1) return;
  q.statements.splice(sIdx, 1);
  q.answer.splice(sIdx, 1);
  renderAdminQuestions();
}

function setAdminCategoryKey(idx, sIdx, chosenCat) {
  adminQuestions[idx].answer[sIdx] = chosenCat;
  renderAdminQuestions();
}

function toggleAdminAnswerKey(idx, letter) {
  const q = adminQuestions[idx];
  if (q.type === 'mcma') {
    if (q.answer.includes(letter)) {
      if (q.answer.length > 1) q.answer = q.answer.filter(l => l !== letter);
    } else {
      q.answer.push(letter);
      q.answer.sort();
    }
  } else {
    q.answer = [letter];
  }
  renderAdminQuestions();
}

function handleAdminImageUpload(event, idx) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function (e) {
    const img = new Image();
    img.onload = function () {
      const canvas = document.createElement('canvas');
      const MAX_W = 680;
      const scale = img.width > MAX_W ? MAX_W / img.width : 1;
      canvas.width = img.width * scale;
      canvas.height = img.height * scale;

      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      adminQuestions[idx].image = canvas.toDataURL('image/jpeg', 0.72);
      renderAdminQuestions();
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function buildPacketObject() {
  const title = document.getElementById('admTitle').value.trim() || 'Paket Tryout LBB';
  const targetClass = document.getElementById('admTargetClass').value || '6 SD';
  const startTime = document.getElementById('admStartTime').value || '';
  const endTime = document.getElementById('admEndTime').value || '';
  const rawDuration = parseInt(document.getElementById('admDuration').value) || 60;
  const duration = getEffectivePacketDurationMinutes({ duration: rawDuration, startTime, endTime });
  const optionCount = parseInt(document.getElementById('admOptionCount').value) || 4;
  const token = document.getElementById('admToken').value.trim().toUpperCase() || 'TRYOUT6A';
  const mcmaRule = document.getElementById('admMcmaRule').value;
  const showScoreToStudent = document.getElementById('admShowScoreToStudent')?.value === 'true';
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

  const uniqueSubjects = [...new Set(adminQuestions.map(q => q.subject || adminSubjects[0]))];
  const subtitle = `${uniqueSubjects.join(' & ')} • ${adminQuestions.length} Soal`;

  return {
    fileName: `${slug || 'paket-tryout'}.json`,
    packetObj: {
      title,
      subtitle,
      targetClass,
      startTime,
      endTime,
      duration,
      optionCount,
      token,
      mcmaRule,
      showScoreToStudent,
      subjects: uniqueSubjects,
      questionCount: adminQuestions.length,
      questions: adminQuestions.map(q => {
        const qOptCount = getQuestionOptionCount(q);
        const base = {
          type: q.type,
          subject: q.subject || adminSubjects[0],
          isHots: !!q.isHots,
          text: q.text,
          image: q.image,
          answer: q.answer,
          points: q.points
        };
        if (q.type === 'category') {
          base.categories = q.categories;
          base.statements = q.statements;
        } else {
          base.optionCount = qOptCount;
          base.options = (q.options || []).slice(0, qOptCount);
        }
        return base;
      })
    }
  };
}

function exportPacketJson() {
  if (adminQuestions.length === 0) {
    alert('Tambahkan minimal 1 soal terlebih dahulu.');
    return;
  }

  const { fileName, packetObj } = buildPacketObject();
  const blob = new Blob([JSON.stringify(packetObj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

async function publishPacketDirectlyToWeb() {
  if (adminQuestions.length === 0) {
    alert('Tambahkan minimal 1 soal terlebih dahulu.');
    return;
  }

  const { fileName, packetObj } = buildPacketObject();
  const btn = document.getElementById('btnPublishDirectWeb');
  if (!btn || btn.dataset.animating) return;

  btn.dataset.animating = '1';
  const oriHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerText = 'Menerapkan ke Web CBT...';

  const payloadObj = {
    action: 'publish_packet_web',
    packetTitle: packetObj.title,
    targetClass: packetObj.targetClass,
    questionCount: adminQuestions.length,
    fileName: fileName,
    packetData: packetObj
  };

  try {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = DEFAULT_GOOGLE_SCRIPT_URL;
    form.target = 'hiddenFrame';
    form.style.display = 'none';

    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'payload';
    input.value = JSON.stringify(payloadObj);

    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();

    setTimeout(() => form.remove(), 1000);

    btn.classList.add('btn-success-state');
    btn.innerHTML = `<i data-lucide="check-circle"></i> Aktif di Web CBT!`;
    refreshIcons();

    setTimeout(() => {
      loadAllAvailablePackets();
      btn.classList.remove('btn-success-state');
      btn.disabled = false;
      btn.innerHTML = oriHtml;
      delete btn.dataset.animating;
      refreshIcons();
    }, 2500);
  } catch (err) {
    btn.disabled = false;
    btn.innerHTML = oriHtml;
    delete btn.dataset.animating;
    alert('Gagal mengirim ke server. Gunakan tombol Download Cadangan (.JSON).');
  }
}

function importPacketJson(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = function (e) {
    try {
      const data = JSON.parse(e.target.result);
      loadPacketIntoAdminEditor(data);
      switchAdminTab('questions');
      alert('Paket soal berhasil dimuat untuk diedit!');
    } catch (_) {
      alert('File JSON tidak valid.');
    }
  };
  reader.readAsText(file);
}

// ==================== FITUR MODE PILIH & HAPUS DATA (REKAP & MONITORING) ====================
function getTableDataset(type) {
  return type === 'lock' ? allLockedRows : getPaginatedRecapRows();
}

function getRowUniqueKey(type, item, index) {
  if (type === 'lock') {
    return String(item.sessionId || `${item.studentName || ''}_${item.timestamp || ''}_${index}`);
  }
  return String(item.rowIndex ?? `${item.name || ''}_${item.timestamp || ''}_${index}`);
}

function toggleTableDeleteMode(type) {
  const state = deleteModeState[type];
  if (!state) return;

  state.active = !state.active;
  state.selectedIds.clear();

  const bar = document.getElementById(`deleteActionBar-${type}`);
  const selectAllEl = document.getElementById(`selectAll-${type}`);
  if (bar) bar.classList.toggle('hidden', !state.active);
  if (selectAllEl) selectAllEl.checked = false;

  updateSelectedCountLabel(type);

  if (type === 'lock') {
    renderLockedStudentsTable();
  } else {
    renderRecapTable();
  }
  refreshIcons();
}

function toggleRowSelection(type, rowKey, checked) {
  const state = deleteModeState[type];
  if (!state) return;

  if (checked) state.selectedIds.add(rowKey);
  else state.selectedIds.delete(rowKey);

  const rows = getTableDataset(type);
  const selectAllEl = document.getElementById(`selectAll-${type}`);
  if (selectAllEl) {
    selectAllEl.checked = rows.length > 0 && state.selectedIds.size === rows.length;
  }
  updateSelectedCountLabel(type);
}

function toggleSelectAllRows(type, checked) {
  const state = deleteModeState[type];
  if (!state) return;

  state.selectedIds.clear();
  if (checked) {
    const rows = getTableDataset(type);
    rows.forEach((item, idx) => {
      state.selectedIds.add(getRowUniqueKey(type, item, idx));
    });
  }

  document.querySelectorAll(`.row-select-checkbox[data-delete-type="${type}"]`).forEach(cb => {
    cb.checked = checked;
  });
  updateSelectedCountLabel(type);
}

function updateSelectedCountLabel(type) {
  const labelEl = document.getElementById(`selectedCount-${type}`);
  if (labelEl) {
    labelEl.innerText = deleteModeState[type]?.selectedIds.size || 0;
  }
}

async function deleteSelectedRows(type) {
  const state = deleteModeState[type];
  if (!state || state.selectedIds.size === 0) {
    alert('Pilih minimal satu data terlebih dahulu sebelum menghapus.');
    return;
  }

  const totalSelected = state.selectedIds.size;
  if (!confirm(`Yakin ingin menghapus ${totalSelected} data terpilih?`)) return;

  const keysToDelete = Array.from(state.selectedIds);

  if (type === 'lock') {
    allLockedRows = allLockedRows.filter(
      (item, idx) => !keysToDelete.includes(getRowUniqueKey('lock', item, idx))
    );
    state.selectedIds.clear();
    const selectAllEl = document.getElementById('selectAll-lock');
    if (selectAllEl) selectAllEl.checked = false;
    renderLockedStudentsTable();
    renderDashboardActivityFeed();
    updateAdminDashboardStats();
  } else {
    allRecapRows = allRecapRows.filter(
      (item, idx) => !keysToDelete.includes(getRowUniqueKey('recap', item, idx))
    );
    state.selectedIds.clear();
    const selectAllEl = document.getElementById('selectAll-recap');
    if (selectAllEl) selectAllEl.checked = false;
    applyRecapFilters();
    renderDashboardActivityFeed();
    updateAdminDashboardStats();
  }

  updateSelectedCountLabel(type);

  try {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: type === 'lock' ? 'delete_lock_records' : 'delete_result_records',
        keys: keysToDelete
      })
    });
  } catch (_) {}
}

// ==================== 5. MONITORING & REMOTE UNLOCK ADMIN ====================
async function fetchLockedStudents() {
  const tbody = document.getElementById('lockedStudentsTableBody');
  const badge = document.getElementById('sideLockedCountBadge');
  const isDel = deleteModeState.lock.active;
  const colSpan = isDel ? 8 : 7;
  if (!tbody) return;

  tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:18px;">Memeriksa status keamanan peserta...</td></tr>`;

  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_locked_students&t=${Date.now()}`);
    const data = await res.json();
    allLockedRows = (data.status === 'ok' && Array.isArray(data.locks)) ? data.locks : [];
    renderLockedStudentsTable();
    renderDashboardActivityFeed();
    updateAdminDashboardStats();
  } catch (err) {
    if (badge) badge.innerText = '0';
    tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:18px; color:var(--primary);">Gagal memuat monitoring. Pastikan Apps Script mendukung action=get_locked_students.</td></tr>`;
  }
}

function renderLockedStudentsTable() {
  const thead = document.getElementById('lockedStudentsTableHead');
  const tbody = document.getElementById('lockedStudentsTableBody');
  const badge = document.getElementById('sideLockedCountBadge');
  if (!tbody) return;

  const isDel = deleteModeState.lock.active;
  const colSpan = isDel ? 8 : 7;

  if (thead) {
    thead.innerHTML = `
      <tr>
        ${isDel ? '<th style="width:42px; text-align:center;">Pilih</th>' : ''}
        <th>Waktu Terkunci</th>
        <th>Nama Siswa</th>
        <th>Kelas / Sekolah</th>
        <th>Paket Ujian</th>
        <th>Pelanggaran</th>
        <th>Status</th>
        <th>Aksi Pengawas</th>
      </tr>
    `;
  }

  const activeLocks = allLockedRows.filter(item => item.lockStatus === 'LOCKED');
  if (badge) badge.innerText = activeLocks.length;

  if (allLockedRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:22px; color:var(--text-muted);">Belum ada pelanggaran keluar tab / layar terkunci.</td></tr>`;
    return;
  }

  tbody.innerHTML = allLockedRows.map((item, idx) => {
    const rowKey = getRowUniqueKey('lock', item, idx);
    const safeKey = rowKey.replace(/'/g, "\\'");
    const isChecked = deleteModeState.lock.selectedIds.has(rowKey) ? 'checked' : '';
    const isLocked = item.lockStatus === 'LOCKED';

    const statusHtml = isLocked
      ? `<span class="tab-badge-warn">TERKUNCI</span>`
      : `<span class="tab-badge-ok">DIBUKA</span>`;
    const actionHtml = isLocked
      ? `<button type="button" class="btn-primary-sm" onclick="remoteUnlockStudent('${item.sessionId}')">Buka Kunci</button>`
      : `<span class="muted-text">Selesai</span>`;

    return `
      <tr>
        ${isDel ? `<td style="text-align:center;"><input type="checkbox" class="row-select-checkbox" data-delete-type="lock" ${isChecked} onchange="toggleRowSelection('lock', '${safeKey}', this.checked)" /></td>` : ''}
        <td>${item.timestamp}</td>
        <td><strong>${item.studentName}</strong></td>
        <td>${item.stuClass} • ${item.school}</td>
        <td>${item.packetTitle}</td>
        <td><strong style="color:#dc2626;">${item.violations}x</strong></td>
        <td>${statusHtml}</td>
        <td>${actionHtml}</td>
      </tr>
    `;
  }).join('');
}

async function remoteUnlockStudent(sessionId) {
  try {
    await fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'remote_unlock',
        sessionId: sessionId
      })
    });
    setTimeout(() => fetchLockedStudents(), 1000);
  } catch (_) {
    alert('Gagal mengirim sinyal buka kunci.');
  }
}

// ==================== 6. REKAP NILAI, SEARCH INSTAN, PAGINATION & PRINT ====================
async function fetchRecapFromSheets() {
  const btn = document.getElementById('btnFetchRecap');
  const tbody = document.getElementById('recapTableBody');
  const colSpan = deleteModeState.recap.active ? 12 : 11;

  const oriHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Memuat...';
  }
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:20px;">Mengambil data nilai dari Google Sheets...</td></tr>`;
  }

  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_results&t=${Date.now()}`);
    const data = await res.json();

    if (data.status === 'ok' && Array.isArray(data.rows)) {
      allRecapRows = data.rows;
      populateRecapFilterOptions();
      applyRecapFilters();
      renderDashboardActivityFeed();
      updateAdminDashboardStats();
    } else {
      throw new Error('Format data tidak valid');
    }
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:20px; color:var(--primary);">Gagal memuat data. Pastikan Google Apps Script sudah di-deploy dengan akses "Anyone".</td></tr>`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = oriHtml;
      refreshIcons();
    }
  }
}

function populateRecapFilterOptions() {
  const pktSelect = document.getElementById('filterRecapPacket');
  const schSelect = document.getElementById('filterRecapSchool');
  const clsSelect = document.getElementById('filterRecapClass');

  const uniquePackets = [...new Set(allRecapRows.map(r => r.packetTitle).filter(Boolean))].sort();
  const uniqueSchools = [...new Set(allRecapRows.map(r => r.school).filter(Boolean))].sort();
  const uniqueClasses = [...new Set(allRecapRows.map(r => r.stuClass).filter(Boolean))].sort();

  pktSelect.innerHTML = `<option value="">Semua Paket Ujian</option>` +
    uniquePackets.map(p => `<option value="${p}">${p}</option>`).join('');
  schSelect.innerHTML = `<option value="">Semua Asal Sekolah</option>` +
    uniqueSchools.map(s => `<option value="${s}">${s}</option>`).join('');
  clsSelect.innerHTML = `<option value="">Semua Kelas</option>` +
    uniqueClasses.map(c => `<option value="${c}">${c}</option>`).join('');
}

function handleRecapSearch() {
  recapCurrentPage = 1;
  applyRecapFilters();
}

function changeRecapPageSize() {
  const sel = document.getElementById('recapPageSize');
  recapPageSize = parseInt(sel ? sel.value : '10') || 10;
  recapCurrentPage = 1;
  renderRecapTable();
}

function goToRecapPage(pageNum) {
  recapCurrentPage = pageNum;
  renderRecapTable();
}

function getPaginatedRecapRows() {
  const start = (recapCurrentPage - 1) * recapPageSize;
  return filteredRecapRows.slice(start, start + recapPageSize);
}

function applyRecapFilters() {
  const fPkt = document.getElementById('filterRecapPacket')?.value || '';
  const fSch = document.getElementById('filterRecapSchool')?.value || '';
  const fCls = document.getElementById('filterRecapClass')?.value || '';
  const sortBy = document.getElementById('sortRecapBy')?.value || 'newest';
  const searchKw = (document.getElementById('recapSearchInput')?.value || '').trim().toLowerCase();

  filteredRecapRows = allRecapRows.filter(r => {
    if (fPkt && r.packetTitle !== fPkt) return false;
    if (fSch && r.school !== fSch) return false;
    if (fCls && r.stuClass !== fCls) return false;
    if (searchKw) {
      const hay = `${r.name || ''} ${r.school || ''} ${r.stuClass || ''} ${r.packetTitle || ''}`.toLowerCase();
      if (!hay.includes(searchKw)) return false;
    }
    return true;
  });

  if (sortBy === 'score_desc') {
    filteredRecapRows.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const hotsA = parseInt(a.hotsCorrect) || 0;
      const hotsB = parseInt(b.hotsCorrect) || 0;
      if (hotsB !== hotsA) return hotsB - hotsA;
      const durA = parseInt(a.durationSeconds) || 999999;
      const durB = parseInt(b.durationSeconds) || 999999;
      return durA - durB;
    });
  } else if (sortBy === 'name_asc') {
    filteredRecapRows.sort((a, b) => a.name.localeCompare(b.name));
  } else if (sortBy === 'class_asc') {
    filteredRecapRows.sort((a, b) => a.stuClass.localeCompare(b.stuClass) || a.name.localeCompare(b.name));
  } else {
    filteredRecapRows.sort((a, b) => b.rowIndex - a.rowIndex);
  }

  recapCurrentPage = 1;
  renderRecapTable();
}

function renderRecapTable() {
  const thead = document.getElementById('recapTableHead');
  const tbody = document.getElementById('recapTableBody');
  const countLabel = document.getElementById('recapCountLabel');
  const avgLabel = document.getElementById('recapAvgLabel');
  const pageInfoEl = document.getElementById('recapPaginationInfo');
  const pageControlsEl = document.getElementById('recapPaginationControls');

  const isDel = deleteModeState.recap.active;
  const colSpan = isDel ? 12 : 11;

  if (thead) {
    thead.innerHTML = `
      <tr>
        ${isDel ? '<th style="width:42px; text-align:center;">Pilih</th>' : ''}
        <th>No</th>
        <th>Waktu</th>
        <th>Paket Ujian</th>
        <th>Nama Siswa</th>
        <th>Sekolah</th>
        <th>Kelas</th>
        <th>Skor</th>
        <th>Benar</th>
        <th>HOTS</th>
        <th>Durasi</th>
        <th>Pelanggaran</th>
      </tr>
    `;
  }

  const totalCount = filteredRecapRows.length;
  const avg = totalCount > 0
    ? (filteredRecapRows.reduce((sum, r) => sum + (Number(r.score) || 0), 0) / totalCount).toFixed(2)
    : '0';

  if (countLabel) countLabel.innerText = `Total ${totalCount} data siswa`;
  if (avgLabel) avgLabel.innerText = `Rata-rata Skor: ${avg}`;

  const totalPages = Math.max(1, Math.ceil(totalCount / recapPageSize));
  if (recapCurrentPage > totalPages) recapCurrentPage = totalPages;

  const startIndex = (recapCurrentPage - 1) * recapPageSize;
  const visibleRows = filteredRecapRows.slice(startIndex, startIndex + recapPageSize);

  if (pageInfoEl) {
    const showFrom = totalCount === 0 ? 0 : startIndex + 1;
    const showTo = Math.min(startIndex + recapPageSize, totalCount);
    pageInfoEl.innerText = `Showing ${showFrom} to ${showTo} of ${totalCount} entries`;
  }

  if (pageControlsEl) {
    if (totalCount <= recapPageSize) {
      pageControlsEl.innerHTML = '';
    } else {
      let btnsHtml = `<button type="button" class="page-num-btn" ${recapCurrentPage === 1 ? 'disabled' : ''} onclick="goToRecapPage(${recapCurrentPage - 1})">Previous</button>`;
      for (let p = 1; p <= totalPages; p++) {
        btnsHtml += `<button type="button" class="page-num-btn ${p === recapCurrentPage ? 'active' : ''}" onclick="goToRecapPage(${p})">${p}</button>`;
      }
      btnsHtml += `<button type="button" class="page-num-btn" ${recapCurrentPage === totalPages ? 'disabled' : ''} onclick="goToRecapPage(${recapCurrentPage + 1})">Next</button>`;
      pageControlsEl.innerHTML = btnsHtml;
    }
  }

  if (!tbody) return;
  if (totalCount === 0) {
    tbody.innerHTML = `<tr><td colspan="${colSpan}" style="text-align:center; padding:20px; color:var(--text-muted);">Tidak ada data yang sesuai filter atau pencarian.</td></tr>`;
    return;
  }

  tbody.innerHTML = visibleRows.map((r, i) => {
    const globalNumber = startIndex + i + 1;
    const rowKey = getRowUniqueKey('recap', r, startIndex + i);
    const safeKey = rowKey.replace(/'/g, "\\'");
    const isChecked = deleteModeState.recap.selectedIds.has(rowKey) ? 'checked' : '';

    const tabBadge = r.tabSwitches > 0
      ? `<span class="tab-badge-warn">${r.tabSwitches}x Terkunci</span>`
      : `<span class="tab-badge-ok">Aman (0x)</span>`;

    return `
      <tr>
        ${isDel ? `<td style="text-align:center;"><input type="checkbox" class="row-select-checkbox" data-delete-type="recap" ${isChecked} onchange="toggleRowSelection('recap', '${safeKey}', this.checked)" /></td>` : ''}
        <td>${globalNumber}</td>
        <td>${r.timestamp}</td>
        <td><strong>${r.packetTitle}</strong></td>
        <td>${r.name}</td>
        <td>${r.school}</td>
        <td>${r.stuClass}</td>
        <td><strong style="color:var(--primary);">${r.score}</strong></td>
        <td>${r.correctCount}</td>
        <td>${r.hotsScore || '-'}</td>
        <td>${r.durationFormatted || '-'}</td>
        <td>${tabBadge}</td>
      </tr>
    `;
  }).join('');
}

function printRecapTable() {
  document.body.classList.add('printing-recap');
  window.print();
  setTimeout(() => document.body.classList.remove('printing-recap'), 500);
}

function exportRecapToExcelCsv() {
  if (!filteredRecapRows || filteredRecapRows.length === 0) {
    alert('Belum ada data nilai untuk diunduh. Klik "Refresh" terlebih dahulu.');
    return;
  }

  const headers = [
    'Peringkat / No',
    'Waktu Selesai',
    'Paket Ujian',
    'Nama Siswa',
    'Asal Sekolah',
    'Kelas / No Peserta',
    'Skor Akhir (Skala 100)',
    'Poin Mentah',
    'Jumlah Benar',
    'Capaian HOTS',
    'Rincian Nilai Mapel',
    'Durasi Pengerjaan',
    'Pelanggaran Layar (x)',
    'Rincian Jawaban'
  ];

  const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;

  const csvLines = [
    headers.map(escapeCsv).join(';'),
    ...filteredRecapRows.map((r, i) => [
      i + 1,
      r.timestamp,
      r.packetTitle,
      r.name,
      r.school,
      r.stuClass,
      String(r.score).replace('.', ','),
      r.rawPoints || r.maxScore,
      r.correctCount,
      r.hotsScore || '-',
      r.subjectBreakdown || '-',
      r.durationFormatted || '-',
      r.tabSwitches,
      r.rawAnswers
    ].map(escapeCsv).join(';'))
  ];

  const csvContent = '\uFEFF' + csvLines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);

  const fPkt = document.getElementById('filterRecapPacket').value || 'Semua-Paket';
  const slug = fPkt.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  const a = document.createElement('a');
  a.href = url;
  a.download = `Rekap-Nilai-${slug}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ==================== INISIALISASI HALAMAN & PEMULIHAN ANTREAN OFFLINE ====================
window.addEventListener('online', () => {
  flushPendingSubmitIfAny();
});

document.addEventListener('DOMContentLoaded', () => {
  loadAllAvailablePackets();
  renderProctorPinReminder();
  syncProctorPinFromCloud();
  flushPendingSubmitIfAny();
  refreshIcons();

  setInterval(() => {
    const adminScreen = document.getElementById('adminScreen');
    const dashTab = document.getElementById('adminTab-dashboard');
    if (adminScreen && !adminScreen.classList.contains('hidden') && dashTab && !dashTab.classList.contains('hidden')) {
      refreshAllDashboardData();
    }
  }, 30000);
});