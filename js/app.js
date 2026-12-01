// ==================== KONFIGURASI UTAMA ====================
const DEFAULT_GOOGLE_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbwMXLtM4WQwOCoDDb-lNpJfyBJR1BP2pRM6CnobiAhdca3hMYhBgw5LaPrA2sMKl-VkbQ/exec';
const ADMIN_MASTER_PIN = 'MjMxMTI2'; // PIN Login Admin: 231126
const PROCTOR_UNLOCK_PIN = '112233'; // PIN Khusus Pengawas Buka Kunci Layar Siswa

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

function saveCustomProctorPin(e) {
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

  // Sinkronkan juga ke Google Sheets agar berlaku di semua perangkat siswa
  fetch(DEFAULT_GOOGLE_SCRIPT_URL, {
    method: 'POST',
    mode: 'no-cors',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      action: 'save_proctor_pin',
      proctorPin: newPin
    })
  }).catch(() => {});

  if (btn) {
    const ori = btn.innerText;
    btn.innerText = 'Tersimpan ✓';
    setTimeout(() => { btn.innerText = ori; }, 1800);
  }
}
const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E'];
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
let lastResultPayload = null;

// Admin State
let adminQuestions = [];
let adminSubjects = ['Umum'];

// Anti-Curang & Screen Lock State
let isExamRunning = false;
let isScreenLocked = false;
let tabSwitchCount = 0;
let examSessionId = '';
let remoteUnlockPoller = null;

// Rekap State
let allRecapRows = [];
let filteredRecapRows = [];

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
  updateAdminDashboardStats();
}

async function handleTokenRoutingLogin(e) {
  e.preventDefault();
  const errEl = document.getElementById('tokenErrorMsg');
  const submitBtn = document.getElementById('btnVerifyTokenSubmit');
  errEl.classList.add('hidden');

  const name = document.getElementById('stuName').value.trim();
  const school = document.getElementById('stuSchool').value.trim();
  const stuClassDetail = document.getElementById('stuClassDetail').value.trim();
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
    const effectiveDuration = getEffectivePacketDurationMinutes(foundPacket);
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
            <span class="pkt-mini-pill">${effectiveDuration} Menit</span>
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
    submitBtn.innerText = 'Cek Paket Ujian';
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

  // Aktifkan Fullscreen Browser saat ujian dimulai
  try {
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch (_) {}

  startExamSession();
}

// ==================== 2. SESI UJIAN CBT, JADWAL SERENTAK, MULTI-SECTION & HOTS ====================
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

function startExamSession() {
  studentAnswers = {};
  doubtQuestions = {};
  currentQIndex = 0;
  activeSubjectFilter = 'ALL';
  examStartedAtMs = Date.now();

  // Durasi dasar mengikuti selisih startTime - endTime (atau durasi manual jika jadwal kosong)
  let durationSec = getEffectivePacketDurationMinutes(activePacket) * 60;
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
  refreshIcons();

  // Jika siswa me-refresh halaman saat posisi layar masih terkunci, kunci kembali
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
    const mins = Math.floor(remainingSeconds / 60);
    const secs = remainingSeconds % 60;
    displayEl.innerText = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    if (remainingSeconds <= 300) badgeEl.classList.add('danger');
    else badgeEl.classList.remove('danger');
  };

  updateUI();
  timerInterval = setInterval(() => {
    // Cek real-time apakah jam tutup serentak (endTime) sudah lewat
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

function triggerScreenLock(reason, isRestore = false) {
  if (!isRestore) {
    tabSwitchCount++;
  }
  isScreenLocked = true;
  saveProgressLocally();

  const modal = document.getElementById('screenLockModal');
  if (modal) {
    document.getElementById('lockReasonText').innerText =
      `Terdeteksi pelanggaran: ${reason}. Layar ujian otomatis terkunci. Hubungi pengawas di ruangan atau tunggu Admin membuka kunci dari pusat.`;
    document.getElementById('lockStudentLabel').innerText = `${studentInfo.name} (${studentInfo.stuClass})`;
    document.getElementById('lockCountLabel').innerText = `${tabSwitchCount}x Pelanggaran`;
    document.getElementById('lockRemoteStatus').innerText = 'Melaporkan ke server Admin...';
    document.getElementById('supervisorUnlockPin').value = '';
    document.getElementById('unlockPinError').classList.add('hidden');
    modal.classList.remove('hidden');
    refreshIcons();
  }

  sendLockEventToCloud('lock_student');

  if (remoteUnlockPoller) clearInterval(remoteUnlockPoller);
  remoteUnlockPoller = setInterval(() => {
    checkRemoteUnlockManual(true);
  }, 5000);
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
    const statusEl = document.getElementById('lockRemoteStatus');
    if (statusEl && actionType === 'lock_student') {
      statusEl.innerText = 'Tercatat di Panel Admin (Menunggu Buka Kunci)';
    }
  } catch (_) {}
}

function attemptPinUnlock(e) {
  e.preventDefault();
  const pin = document.getElementById('supervisorUnlockPin').value.trim().toUpperCase();
  if (pin === getActiveProctorPin().toUpperCase()) {
    unlockStudentScreen('PIN Pengawas Lokal');
  } else {
    document.getElementById('unlockPinError').classList.remove('hidden');
  }
}

async function checkRemoteUnlockManual(isSilent = false) {
  const statusEl = document.getElementById('lockRemoteStatus');
  if (!isSilent && statusEl) statusEl.innerText = 'Memeriksa izin Admin...';

  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=check_lock_status&sessionId=${encodeURIComponent(examSessionId)}&t=${Date.now()}`);
    const data = await res.json();
    if (data.status === 'unlocked') {
      unlockStudentScreen('Izin Jarak Jauh Admin');
    } else if (!isSilent && statusEl) {
      statusEl.innerText = 'Masih terkunci. Minta Admin klik Buka Kunci di Panel Monitoring.';
    }
  } catch (_) {
    if (!isSilent && statusEl) statusEl.innerText = 'Gagal terhubung ke server. Gunakan PIN Pengawas di tempat.';
  }
}

function unlockStudentScreen(methodLabel) {
  isScreenLocked = false;
  saveProgressLocally();
  if (remoteUnlockPoller) clearInterval(remoteUnlockPoller);
  closeModal('screenLockModal');

  try {
    if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch (_) {}

  const banner = document.getElementById('tabWarningBanner');
  const textEl = document.getElementById('tabWarningText');
  if (banner && textEl) {
    textEl.innerText = `Layar dibuka kembali (${methodLabel}). Total pelanggaran tercatat: ${tabSwitchCount}x.`;
    banner.classList.remove('hidden');
  }
  sendLockEventToCloud('unlock_confirmed');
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
  if (q.isHots) {
    hotsBadge.classList.remove('hidden');
  } else {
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
    const optCount = parseInt(activePacket.optionCount) || 4;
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
  let answered = 0;
  for (let i = 0; i < total; i++) {
    if (isQuestionAnswered(i)) answered++;
  }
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
    if (q.isHots) btn.classList.add('is-hots');

    btn.innerText = idx + 1;
    btn.onclick = () => {
      currentQIndex = idx;
      renderCBTQuestion();
      renderNumberGrid();
    };
    grid.appendChild(btn);
  });
}

// ==================== 3. PENILAIAN OTOMATIS (SKALA 100 PER MAPEL, HOTS & DURASI) ====================
function openConfirmSubmitModal() {
  const total = activePacket.questions.length;
  let answered = 0;
  for (let i = 0; i < total; i++) {
    if (isQuestionAnswered(i)) answered++;
  }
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

  // Hitung skor skala 0-100 untuk masing-masing mapel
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

async function finalizeAndSubmitExam() {
  isExamRunning = false;
  isScreenLocked = false;
  if (timerInterval) clearInterval(timerInterval);
  if (remoteUnlockPoller) clearInterval(remoteUnlockPoller);
  closeModal('confirmSubmitModal');
  closeModal('screenLockModal');

  // Keluar dari mode Fullscreen saat ujian selesai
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
  document.getElementById('resTotalScore').innerText = result.overallScaled100;
  document.getElementById('resMaxScore').innerText = `Skala 100 (Poin Mentah: ${result.totalScore} / ${result.maxScore})`;
  document.getElementById('resAnswered').innerText = result.answeredCount;
  document.getElementById('resCorrect').innerText = result.correctCount;
  document.getElementById('resDurationUsed').innerText = durationFormatted;

  const bdBox = document.getElementById('resSectionBreakdown');
  if (bdBox && (result.subjectScaledList.length > 1 || result.hotsTotalCount > 0)) {
    let html = '';
    if (result.subjectScaledList.length > 1) {
      html += result.subjectScaledList.map(item => `
        <div class="res-bd-row">
          <span>Mapel: <strong>${item.subject}</strong></span>
          <strong>Nilai ${item.scaled100} <small class="muted-text">(${Math.round(item.earned * 100) / 100}/${item.max})</small></strong>
        </div>
      `).join('');
    }
    if (result.hotsTotalCount > 0) {
      html += `
        <div class="res-bd-row" style="background:#fffbeb; border:1px solid #fde68a;">
          <span style="color:#b45309;">Benar Soal <strong>HOTS</strong> (Tie-Breaker Ranking)</span>
          <strong style="color:#b45309;">${result.hotsCorrectCount} / ${result.hotsTotalCount} Soal</strong>
        </div>
      `;
    }
    bdBox.innerHTML = html;
    bdBox.classList.remove('hidden');
  } else if (bdBox) {
    bdBox.classList.add('hidden');
  }

  const subjectSummaryStr = result.subjectScaledList
    .map(s => `${s.subject}:${s.scaled100}`)
    .join(', ');

  lastResultPayload = {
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

  await sendPayloadWithRetry(lastResultPayload);
}

async function sendPayloadWithRetry(payload, maxRetries = 4) {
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
      return;
    } catch (err) {
      if (attempt < maxRetries) {
        const jitterMs = 800 * attempt + Math.floor(Math.random() * 1200);
        await new Promise(r => setTimeout(r, jitterMs));
      } else if (retryBtn) {
        retryBtn.classList.remove('hidden');
      }
    }
  }
}

function retrySendToGoogleSheets() {
  if (lastResultPayload) sendPayloadWithRetry(lastResultPayload);
}

function backToHome() {
  document.getElementById('resultScreen').classList.add('hidden');
  document.getElementById('homeScreen').classList.remove('hidden');
  backToIdentityStep();
}

// ==================== 4. PANEL ADMIN: KELAS (5 SD–12 SMA), TOKEN, JADWAL & MAPEL ====================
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

  renderAdminSubjectChips();

  if (adminQuestions.length === 0) {
    addBulkQuestions(5);
  } else {
    renderAdminQuestions();
  }

  switchAdminTab('recap');
  updateAdminDashboardStats();
  refreshIcons();
}

function exitAdminPanel() {
  document.getElementById('adminScreen').classList.add('hidden');
  document.getElementById('homeScreen').classList.remove('hidden');
  switchPortalRole('student');
}

function toggleAdminSoalFolder() {
  const submenu = document.getElementById('adminSoalSubmenu');
  const group = document.getElementById('adminSoalFolderGroup');
  if (!submenu || !group) return;

  const isCurrentlyHidden = submenu.classList.contains('hidden');
  if (isCurrentlyHidden) {
    submenu.classList.remove('hidden');
    group.classList.add('open');

    // Jika belum berada di salah satu tab dalam folder Soal, langsung buka langkah 1
    const activeTabBtn = document.querySelector('.admin-nav-item.active');
    const activeTabName = activeTabBtn ? activeTabBtn.dataset.tab : '';
    if (activeTabName !== 'settings' && activeTabName !== 'questions') {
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

  // Pastikan folder Soal terbuka otomatis saat membuka langkah 1 (settings) atau langkah 2 (questions)
  const submenu = document.getElementById('adminSoalSubmenu');
  const group = document.getElementById('adminSoalFolderGroup');
  if (submenu && group && (tabName === 'settings' || tabName === 'questions')) {
    submenu.classList.remove('hidden');
    group.classList.add('open');
  }

  document.querySelectorAll('.admin-tab-pane').forEach(pane => {
    pane.classList.add('hidden');
  });

  const activePane = document.getElementById(`adminTab-${tabName}`);
  if (activePane) activePane.classList.remove('hidden');

  if (tabName === 'recap' && allRecapRows.length === 0) {
    fetchRecapFromSheets();
  }
  if (tabName === 'monitoring') {
    fetchLockedStudents();
  }

  updateAdminDashboardStats();
  refreshIcons();
}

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
  const duration = getEffectivePacketDurationMinutes({
    duration: rawDuration,
    startTime: startStr,
    endTime: endStr
  });

  const sideBadge = document.getElementById('sideQCountBadge');
  const dashQ = document.getElementById('dashDraftQCount');
  const dashHots = document.getElementById('dashDraftHotsCount');
  const dashTok = document.getElementById('dashDraftToken');
  const dashDur = document.getElementById('dashDraftDuration');
  const dashInstalled = document.getElementById('dashInstalledCount');
  const pubTitle = document.getElementById('pubPreviewTitle');
  const pubMeta = document.getElementById('pubPreviewMeta');
  const pubSched = document.getElementById('pubPreviewSchedule');

  if (sideBadge) sideBadge.innerText = qCount;
  if (dashQ) dashQ.innerText = `${qCount} Soal`;
  if (dashHots) dashHots.innerText = `${hotsCount} Soal HOTS`;
  if (dashTok) dashTok.innerText = token;
  if (dashDur) dashDur.innerText = `Kelas ${targetClass} • ${duration}m`;
  if (dashInstalled) dashInstalled.innerText = `${availablePackets.length} Paket`;
  if (pubTitle) pubTitle.innerText = title;
  if (pubMeta) pubMeta.innerText = `Kelas ${targetClass} • ${qCount} Soal (${hotsCount} HOTS) • ${duration} Menit • Token: ${token}`;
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
      listEl.innerHTML = availablePackets.map(p => {
        const qLen = p.questionCount || (p.questions ? p.questions.length : 0);
        const pDur = getEffectivePacketDurationMinutes(p);
        return `
          <div class="dash-packet-row">
            <div>
              <strong>${p.title}</strong>
              <div class="muted-text">Token: <strong>${p.token || '-'}</strong> → Kelas ${p.targetClass || '6 SD'}</div>
            </div>
            <span class="tag-mini">${qLen} Soal • ${pDur}m</span>
          </div>
        `;
      }).join('');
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

function createEmptyQuestion() {
  const lastQuestion = adminQuestions.length > 0 ? adminQuestions[adminQuestions.length - 1] : null;
  const inheritedSubject = lastQuestion ? lastQuestion.subject : (adminSubjects[0] || 'Umum');

  return {
    type: 'single',
    subject: inheritedSubject,
    isHots: false,
    text: '',
    image: '',
    options: ['', '', '', '', ''],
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
  renderAdminQuestions();
}

function toggleAdminQuestionHots(idx) {
  adminQuestions[idx].isHots = !adminQuestions[idx].isHots;
  renderAdminQuestions();
}

function renderAdminQuestions() {
  const container = document.getElementById('adminQuestionsContainer');
  const optCount = parseInt(document.getElementById('admOptionCount').value) || 4;
  const letters = OPTION_LETTERS.slice(0, optCount);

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
      const keysHtml = letters.map(l => {
        const isAct = q.answer.includes(l) ? 'active' : '';
        return `<button type="button" class="key-chip ${isAct}" onclick="toggleAdminAnswerKey(${idx}, '${l}')">${l}</button>`;
      }).join('');

      const optInputsHtml = letters.map((l, optIdx) => `
        <input type="text" placeholder="Teks opsi ${l} (opsional jika soal cetak)"
          value="${(q.options[optIdx] || '').replace(/"/g, '&quot;')}"
          onchange="adminQuestions[${idx}].options[${optIdx}] = this.value"
          style="margin-top:6px;" />
      `).join('');

      answerSectionHtml = `
        <div class="form-group">
          <label>Teks Pilihan Jawaban (Opsional)</label>
          ${optInputsHtml}
        </div>

        <div class="form-group" style="margin-bottom:0;">
          <label>Kunci Jawaban Benar ${q.type === 'mcma' ? '(Bisa klik lebih dari 1 huruf)' : ''}</label>
          <div class="admin-key-selector">${keysHtml}</div>
        </div>
      `;
    }

    item.innerHTML = `
      <div class="admin-q-item-top">
        <strong>Nomor ${idx + 1}</strong>
        <button type="button" class="btn-del-q" onclick="deleteAdminQuestion(${idx})">Hapus Nomor</button>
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
            onclick="toggleAdminQuestionHots(${idx})"
          >
            <span class="hots-check-box">${q.isHots ? '✓' : ''}</span>
            <span>Soal HOTS</span>
          </button>
        </div>
      </div>

      <div class="form-group">
        <label>Teks Soal / Pengantar (Opsional jika pakai lembar cetak PDF)</label>
        <textarea rows="2" placeholder="Ketik teks soal atau kosongkan..." onchange="adminQuestions[${idx}].text = this.value">${q.text || ''}</textarea>
      </div>

      <div class="form-group">
        <label>Gambar Soal (Jika Ada — Otomatis Dikompresi Ringan)</label>
        <input type="file" accept="image/*" onchange="handleAdminImageUpload(event, ${idx})" />
        ${q.image ? `<img src="${q.image}" class="adm-img-preview" />` : ''}
      </div>

      ${answerSectionHtml}
    `;
    container.appendChild(item);
  });
}

function changeAdminQType(idx, newType) {
  const q = adminQuestions[idx];
  q.type = newType;

  if (newType === 'category') {
    if (!q.categories || q.categories.length < 2) q.categories = ['Benar', 'Salah'];
    if (!q.statements || q.statements.length === 0) q.statements = ['', '', ''];
    q.answer = q.statements.map((_, i) => (q.answer[i] && q.categories.includes(q.answer[i])) ? q.answer[i] : q.categories[0]);
  } else if (newType === 'single') {
    if (!OPTION_LETTERS.includes(q.answer[0])) q.answer = ['A'];
    else q.answer = [q.answer[0]];
  } else if (newType === 'mcma') {
    if (!q.answer.length || !OPTION_LETTERS.includes(q.answer[0])) q.answer = ['A'];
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
  const duration = parseInt(document.getElementById('admDuration').value) || 60;
  const optionCount = parseInt(document.getElementById('admOptionCount').value) || 4;
  const token = document.getElementById('admToken').value.trim().toUpperCase() || 'TRYOUT6A';
  const mcmaRule = document.getElementById('admMcmaRule').value;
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
      subjects: uniqueSubjects,
      questionCount: adminQuestions.length,
      questions: adminQuestions.map(q => {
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
          base.options = q.options.slice(0, optionCount);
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
      document.getElementById('admTitle').value = data.title || '';
      document.getElementById('admTargetClass').value = ALLOWED_CLASSES.includes(data.targetClass) ? data.targetClass : '6 SD';
      document.getElementById('admStartTime').value = data.startTime || '';
      document.getElementById('admEndTime').value = data.endTime || '';
      document.getElementById('admDuration').value = data.duration || 60;
      document.getElementById('admOptionCount').value = data.optionCount || 4;
      document.getElementById('admToken').value = data.token || 'TRYOUT6A';
      document.getElementById('admMcmaRule').value = data.mcmaRule || 'all_or_nothing';

      adminSubjects = (data.subjects && data.subjects.length) ? data.subjects : ['Umum'];
      renderAdminSubjectChips();

      adminQuestions = (data.questions || []).map(q => ({
        type: q.type || 'single',
        subject: q.subject || adminSubjects[0],
        isHots: !!q.isHots,
        text: q.text || '',
        image: q.image || '',
        options: q.options || ['', '', '', '', ''],
        categories: q.categories || ['Benar', 'Salah'],
        statements: q.statements || ['', '', ''],
        answer: q.answer || (q.type === 'category' ? ['Benar', 'Benar', 'Benar'] : ['A']),
        points: q.points || 2.5
      }));

      renderAdminQuestions();
      switchAdminTab('questions');
      alert('Paket soal berhasil dimuat untuk diedit!');
    } catch (_) {
      alert('File JSON tidak valid.');
    }
  };
  reader.readAsText(file);
}

// ==================== 5. MONITORING & REMOTE UNLOCK ADMIN ====================
async function fetchLockedStudents() {
  const tbody = document.getElementById('lockedStudentsTableBody');
  const badge = document.getElementById('sideLockedCountBadge');
  if (!tbody) return;

  tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:18px;">Memeriksa status keamanan peserta...</td></tr>`;

  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_locked_students&t=${Date.now()}`);
    const data = await res.json();
    const list = (data.status === 'ok' && Array.isArray(data.locks)) ? data.locks : [];

    const activeLocks = list.filter(item => item.lockStatus === 'LOCKED');
    if (badge) badge.innerText = activeLocks.length;

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:22px; color:var(--text-muted);">Belum ada pelanggaran keluar tab / layar terkunci.</td></tr>`;
      return;
    }

    tbody.innerHTML = list.map(item => {
      const isLocked = item.lockStatus === 'LOCKED';
      const statusHtml = isLocked
        ? `<span class="tab-badge-warn">TERKUNCI</span>`
        : `<span class="tab-badge-ok">DIBUKA</span>`;
      const actionHtml = isLocked
        ? `<button type="button" class="btn-primary-sm" onclick="remoteUnlockStudent('${item.sessionId}')">Buka Kunci</button>`
        : `<span class="muted-text">Selesai</span>`;

      return `
        <tr>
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
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:18px; color:var(--primary);">Gagal memuat monitoring. Pastikan Apps Script mendukung action=get_locked_students.</td></tr>`;
  }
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

// ==================== 6. REKAP NILAI, PERINGKAT OTOMATIS & EKSPOR EXCEL ====================
async function fetchRecapFromSheets() {
  const btn = document.getElementById('btnFetchRecap');
  const tbody = document.getElementById('recapTableBody');

  const oriHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Memuat...';
  }
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center; padding:20px;">Mengambil data nilai dari Google Sheets...</td></tr>`;
  }

  try {
    const res = await fetch(`${DEFAULT_GOOGLE_SCRIPT_URL}?action=get_results&t=${Date.now()}`);
    const data = await res.json();

    if (data.status === 'ok' && Array.isArray(data.rows)) {
      allRecapRows = data.rows;
      populateRecapFilterOptions();
      applyRecapFilters();
    } else {
      throw new Error('Format data tidak valid');
    }
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="11" style="text-align:center; padding:20px; color:var(--primary);">Gagal memuat data. Pastikan Google Apps Script sudah di-deploy dengan akses "Anyone".</td></tr>`;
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

function applyRecapFilters() {
  const fPkt = document.getElementById('filterRecapPacket').value;
  const fSch = document.getElementById('filterRecapSchool').value;
  const fCls = document.getElementById('filterRecapClass').value;
  const sortBy = document.getElementById('sortRecapBy').value;

  filteredRecapRows = allRecapRows.filter(r => {
    if (fPkt && r.packetTitle !== fPkt) return false;
    if (fSch && r.school !== fSch) return false;
    if (fCls && r.stuClass !== fCls) return false;
    return true;
  });

  // Tie-breaker Ranking LBB Cendekia: Skor Akhir DESC -> Benar HOTS DESC -> Waktu Pengerjaan Tercepat ASC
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

  renderRecapTable();
}

function renderRecapTable() {
  const tbody = document.getElementById('recapTableBody');
  const countLabel = document.getElementById('recapCountLabel');
  const avgLabel = document.getElementById('recapAvgLabel');

  const count = filteredRecapRows.length;
  const avg = count > 0
    ? (filteredRecapRows.reduce((sum, r) => sum + (Number(r.score) || 0), 0) / count).toFixed(2)
    : '0';

  if (countLabel) countLabel.innerText = `Menampilkan ${count} data siswa`;
  if (avgLabel) avgLabel.innerText = `Rata-rata Skor: ${avg}`;

  if (!tbody) return;
  if (count === 0) {
    tbody.innerHTML = `<tr><td colspan="11" style="text-align:center; padding:20px; color:var(--text-muted);">Tidak ada data yang sesuai filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filteredRecapRows.map((r, i) => {
    const tabBadge = r.tabSwitches > 0
      ? `<span class="tab-badge-warn">${r.tabSwitches}x Terkunci</span>`
      : `<span class="tab-badge-ok">Aman (0x)</span>`;

    return `
      <tr>
        <td>${i + 1}</td>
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

function exportRecapToExcelCsv() {
  if (!filteredRecapRows || filteredRecapRows.length === 0) {
    alert('Belum ada data nilai untuk diunduh. Klik "Tarik Data Nilai" terlebih dahulu.');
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

document.addEventListener('DOMContentLoaded', () => {
  loadAllAvailablePackets();
  renderProctorPinReminder();
  refreshIcons();
});