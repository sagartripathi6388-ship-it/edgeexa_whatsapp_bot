

(() => {
  'use strict';

  const state = {
    authenticated: false,
    pollTimer: null,
    previewObjectUrl: null,
    snapshotPreviewObjectUrl: null,
    parsedSingleCvFile: null,
    aiExtractionConfigured: false,
    bulkCv: {
      rows: [],
      savedHistory: [],
      showSaved: false,
      saveProgress: { done: 0, total: 0 },
      parsing: false,
      saving: false,
      nextLocalId: 1,
    },
    recentlyCreatedIds: new Set(),
    candidates: [],
    cvViewMode: 'all', // 'all' | 'internal' | 'market'
    marketMaskPolicy: {
      nameMode: 'FIRST_ONLY',
      hideContactInfo: true,
      hideLocation: false,
      hideWorkShift: false,
      hideClientLocation: true,
      hideSalaryRange: true,
      hideOriginalFilename: true,
    },
    groups: [],
    spokespeople: [],
    dmSettings: { dmSpokespersonId: '', dmNotifyEmail: '' },
    dmAccessList: [],
    dmAssignedIds: [],
    currentRep: null,
    expandedGroups: new Set(),
    hrIntakeExpanded: false,
    picker: {
      selected: new Set(),
      moduleFilter: 'ALL',
      onApply: null,
    },
  };

  const $ = (id) => document.getElementById(id);

  function showToast(message, isError = false) {
    const toast = $('global-toast');
    toast.textContent = message;
    toast.classList.toggle('error', isError);
    toast.classList.remove('hidden');
    window.clearTimeout(showToast._timer);
    showToast._timer = window.setTimeout(() => toast.classList.add('hidden'), 3500);
  }

  function setPill(el, text, variant) {
    el.textContent = text;
    el.className = `pill ${variant}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
    });
    const isJson = (res.headers.get('content-type') || '').includes('application/json');
    const data = isJson ? await res.json() : {};
    if (res.status === 401 && !url.startsWith('/api/auth/')) {
      showLogin();
      throw new Error('Session expired. Please sign in again.');
    }
    if (!res.ok) {
      const detail = Array.isArray(data.details) ? ` (${data.details.join('; ')})` : '';
      throw new Error((data.error || `Request failed (${res.status})`) + detail);
    }
    return data;
  }

  function showLogin() {
    state.authenticated = false;
    stopPolling();
    $('app-view').classList.add('hidden');
    $('login-view').classList.remove('hidden');
  }

  function showApp() {
    state.authenticated = true;
    $('login-view').classList.add('hidden');
    $('app-view').classList.remove('hidden');
    refreshAll();
    startPolling();
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = window.setInterval(() => {
      if (!state.authenticated) return;
      refreshHealth().catch(() => {});
      refreshWhatsAppStatus().catch(() => {});
    }, 3000);
  }

  function stopPolling() {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  async function refreshAll() {
    await Promise.allSettled([
      refreshHealth(),
      refreshWhatsAppStatus(),
      refreshCandidates(),
      refreshLeads(),
    ]);
  }

  async function refreshHealth() {
    const health = await api('/api/health');
    const waStatus = health.whatsappStatus || 'idle';
    setPill(
      $('health-wa'),
      `WhatsApp: ${waStatus}`,
      waStatus === 'connected' ? 'pill-ok' : waStatus === 'qr' ? 'pill-warn' : 'pill-muted',
    );
    setPill(
      $('health-db'),
      `MongoDB: ${health.db?.connected ? 'connected' : 'offline'}`,
      health.db?.connected ? 'pill-ok' : 'pill-err',
    );
    setPill(
      $('health-cloud'),
      `Cloudinary: ${health.cloudinaryConfigured ? 'ready' : 'not set'}`,
      health.cloudinaryConfigured ? 'pill-ok' : 'pill-warn',
    );
    setPill(
      $('health-mail'),
      `Email: ${health.mailerConfigured ? 'ready' : 'not set'}`,
      health.mailerConfigured ? 'pill-ok' : 'pill-warn',
    );
  }

  async function refreshWhatsAppStatus() {
    const data = await api('/api/whatsapp/status');
    const badge = $('wa-status-badge');
    const variant =
      data.status === 'connected'
        ? 'pill-ok'
        : data.status === 'qr' || data.status === 'connecting'
          ? 'pill-warn'
          : data.status === 'error' || data.status === 'logged_out'
            ? 'pill-err'
            : 'pill-muted';
    setPill(badge, data.status, variant);

    const qrImg = $('wa-qr-image');
    const qrPlaceholder = $('wa-qr-placeholder');
    const instructions = $('wa-instructions');
    const connectedInfo = $('wa-connected-info');
    const errorBox = $('wa-error-box');

    if (data.status === 'qr' && data.qrDataUrl) {
      instructions.classList.remove('hidden');
      qrImg.src = data.qrDataUrl;
      qrImg.classList.remove('hidden');
      qrPlaceholder.classList.add('hidden');
      connectedInfo.classList.add('hidden');
    } else if (data.status === 'connected') {
      instructions.classList.add('hidden');
      qrImg.classList.add('hidden');
      qrPlaceholder.textContent = 'WhatsApp connected';
      qrPlaceholder.classList.remove('hidden');
      connectedInfo.classList.remove('hidden');
      $('wa-phone').textContent = data.connectedUser?.phone || 'Connected';
      $('wa-name').textContent = data.connectedUser?.name || '—';
    } else {
      instructions.classList.remove('hidden');
      qrImg.classList.add('hidden');
      connectedInfo.classList.add('hidden');
      qrPlaceholder.classList.remove('hidden');
      qrPlaceholder.textContent =
        data.status === 'connecting'
          ? 'Connecting to WhatsApp and generating QR code…'
          : 'Click "Start / Generate QR" to connect WhatsApp.';
    }

    if (data.lastError) {
      errorBox.textContent = data.lastError;
      errorBox.classList.remove('hidden');
    } else {
      errorBox.classList.add('hidden');
    }

    if (data.rep) {
      state.currentRep = data.rep;
      const dl = $('rep-details');
      dl.textContent = '';
      for (const [label, value] of [
        ['Name', data.rep.name],
        ['Role', data.rep.role],
        ['Phone', data.rep.phone],
        ['Email', data.rep.email],
        ['Hours', data.rep.hours],
      ]) {
        dl.appendChild(el('dt', '', label));
        dl.appendChild(el('dd', '', value || '—'));
      }
    }
  }

  function revokePreviewUrl() {
    if (state.previewObjectUrl) {
      URL.revokeObjectURL(state.previewObjectUrl);
      state.previewObjectUrl = null;
    }
  }

  function revokeSnapshotPreviewUrl() {
    if (state.snapshotPreviewObjectUrl) {
      URL.revokeObjectURL(state.snapshotPreviewObjectUrl);
      state.snapshotPreviewObjectUrl = null;
    }
  }

  function updateAiModeBadge() {
    const badge = $('ai-mode-badge');
    if (!badge) return;
    if (state.aiExtractionConfigured) {
      setPill(badge, 'AI: Gemini Active', 'pill-ok');
    } else {
      setPill(badge, 'Offline Heuristic Mode', 'pill-warn');
    }
  }

  function openSnapshotPreviewModal({ title, subtitle, imageUrl }) {
    $('snapshot-preview-title').textContent = title || 'Profile Snapshot Preview';
    $('snapshot-preview-subtitle').textContent =
      subtitle || 'EdgeExa auto-generated fallback image (no salary shown).';
    $('snapshot-preview-img').src = imageUrl;
    $('snapshot-preview-modal').classList.remove('hidden');
  }

  function closeSnapshotPreviewModal() {
    $('snapshot-preview-modal').classList.add('hidden');
    $('snapshot-preview-img').removeAttribute('src');
    revokeSnapshotPreviewUrl();
  }

  async function previewSnapshotFromPayload(payload, title) {
    try {
      const res = await fetch('/api/candidates/preview-snapshot', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        showLogin();
        throw new Error('Session expired. Please sign in again.');
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Could not render snapshot preview.');
      }
      const blob = await res.blob();
      revokeSnapshotPreviewUrl();
      state.snapshotPreviewObjectUrl = URL.createObjectURL(blob);
      openSnapshotPreviewModal({
        title: title || 'Auto-Generated Snapshot Preview',
        subtitle: 'Preview only — rendered directly from current fields (salary never shown).',
        imageUrl: state.snapshotPreviewObjectUrl,
      });
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function readCandidateFormPayload() {
    let keyProject;
    let businessOutcomes;
    try {
      const kpRaw = $('cand-key-project').value;
      if (kpRaw) keyProject = JSON.parse(kpRaw);
    } catch {
      keyProject = undefined;
    }
    try {
      const boRaw = $('cand-business-outcomes').value;
      if (boRaw) businessOutcomes = JSON.parse(boRaw);
    } catch {
      businessOutcomes = undefined;
    }
    return {
      candidateId: $('cand-id').value.trim() || 'PREVIEW',
      name: $('cand-name').value.trim() || 'Candidate Profile',
      platform: $('cand-platform').value.trim() || 'ServiceNow',
      title: $('cand-title').value.trim(),
      roleLabel: $('cand-role-label').value.trim(),
      modules: $('cand-modules').value.trim(),
      experienceYearsMin: Number($('cand-exp-min').value || 0),
      serviceNowExperience: $('cand-exp-label').value.trim(),
      itExperience: $('cand-exp-label').value.trim(),
      availability: $('cand-availability').value.trim(),
      location: $('cand-location').value.trim(),
      workShift: $('cand-shift').value.trim(),
      certifications: $('cand-certs').value.trim(),
      summary: $('cand-summary').value.trim(),
      keyProject,
      businessOutcomes,
    };
  }

  function isDocxCandidate(c) {
    const name = String(c?.cvPdfFilename || '').toLowerCase();
    const url = String(c?.cvPdfUrl || '').toLowerCase();
    return name.endsWith('.docx') || url.endsWith('.docx') || c?.cvMimeType?.includes('wordprocessingml');
  }

  function openCandidateForm(candidate = null) {
    revokePreviewUrl();
    state.parsedSingleCvFile = null;
    $('cand-form-error').classList.add('hidden');
    $('single-cv-status').classList.add('hidden');
    $('single-cv-file').value = '';
    $('cand-cv-hash').value = '';
    $('cand-key-project').value = '';
    $('cand-business-outcomes').value = '';
    $('cand-review-status').value = '';
    $('candidate-form').reset();
    updateAiModeBadge();

    if (candidate) {
      $('candidate-form-title').textContent = `Edit ${candidate.candidateId}`;
      $('cand-db-id').value = candidate._id;
      $('cand-id').value = candidate.candidateId || '';
      $('cand-name').value = candidate.name || '';
      $('cand-platform').value = candidate.platform || 'ServiceNow';
      $('cand-title').value = candidate.title || '';
      $('cand-role-label').value = candidate.roleLabel || '';
      $('cand-modules').value = (candidate.modules || []).join(', ');
      $('cand-exp-min').value = candidate.experienceYearsMin ?? '';
      $('cand-exp-label').value = candidate.serviceNowExperience || '';
      $('cand-availability').value = candidate.availability || '';
      $('cand-location').value = candidate.location || '';
      $('cand-shift').value = candidate.workShift || '';
      $('cand-salary-range').value = candidate.salaryRange || '';
      $('cand-contact-phone').value = candidate.contactPhone || '';
      $('cand-contact-email').value = candidate.contactEmail || '';
      $('cand-linkedin-url').value = candidate.linkedinUrl || '';
      $('cand-certs').value = (candidate.certifications || []).join(', ');
      $('cand-role-tags').value = (candidate.roleTags || []).join(', ');
      $('cand-summary').value = candidate.summary || '';
      $('cand-image-url').value = candidate.cvImageUrl || '';
      $('cand-pdf-url').value = candidate.cvPdfUrl || '';
      $('cand-masked-pdf-url').value = candidate.maskedCvPdfUrl || '';
      $('cand-active').checked = candidate.active !== false;
      $('cand-cv-hash').value = candidate.cvFileHash || '';
      $('cand-review-status').value = candidate.reviewStatus || 'APPROVED';
      if (candidate.keyProject) {
        $('cand-key-project').value = JSON.stringify(candidate.keyProject);
      }
      if (Array.isArray(candidate.businessOutcomes) && candidate.businessOutcomes.length > 0) {
        $('cand-business-outcomes').value = JSON.stringify(candidate.businessOutcomes);
      }

      if (candidate.cvPdfUrl) {
        const fmt = isDocxCandidate(candidate) ? 'DOCX' : 'PDF';
        $('cand-pdf-note').textContent = `Current Internal ${fmt} CV: ${candidate.cvPdfFilename || candidate.cvPdfUrl}`;
        $('cand-pdf-note').classList.remove('hidden');
      } else {
        $('cand-pdf-note').classList.add('hidden');
      }
      if (candidate.maskedCvPdfUrl) {
        $('cand-masked-pdf-note').textContent = `Current Custom Masked CV: ${candidate.maskedCvPdfFilename || candidate.maskedCvPdfUrl}`;
        $('cand-masked-pdf-note').classList.remove('hidden');
      } else {
        $('cand-masked-pdf-note').textContent = 'No custom Masked CV uploaded — bot auto-generates a branded zero-PII PDF for Market clients.';
        $('cand-masked-pdf-note').classList.remove('hidden');
      }

      if (candidate.cvImageUrl) {
        $('cand-preview-img').src = candidate.cvImageUrl;
        $('cand-preview-note').textContent = 'Current uploaded snapshot image (used on WhatsApp)';
        $('cand-preview-wrap').classList.remove('hidden');
      } else {
        $('cand-preview-img').src = `/api/candidates/${encodeURIComponent(candidate._id)}/snapshot.png?t=${Date.now()}`;
        $('cand-preview-note').textContent = 'No manual image uploaded — bot sends this auto-generated snapshot.';
        $('cand-preview-wrap').classList.remove('hidden');
      }
    } else {
      $('candidate-form-title').textContent = 'Add Employee';
      $('cand-db-id').value = '';
      $('cand-platform').value = 'ServiceNow';
      $('cand-active').checked = true;
      $('cand-preview-wrap').classList.add('hidden');
      $('cand-pdf-note').classList.add('hidden');
      $('cand-masked-pdf-note').classList.add('hidden');
      api('/api/candidates/next-id')
        .then((d) => {
          if (!$('cand-db-id').value && !$('cand-id').value && d.nextCandidateId) {
            $('cand-id').value = d.nextCandidateId;
          }
        })
        .catch(() => {});
    }

    $('candidate-form-card').classList.remove('hidden');
    $('candidate-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeCandidateForm() {
    revokePreviewUrl();
    state.parsedSingleCvFile = null;
    $('single-cv-status').classList.add('hidden');
    $('single-cv-file').value = '';
    $('candidate-form-card').classList.add('hidden');
    $('candidate-form').reset();
  }

  async function parseSingleCvFile() {
    const file = $('single-cv-file').files?.[0];
    const statusBox = $('single-cv-status');
    if (!file) {
      showToast('Select a PDF or DOCX CV file first.', true);
      return;
    }

    const btn = $('btn-parse-single-cv');
    btn.disabled = true;
    statusBox.className = 'alert';
    statusBox.textContent = `Parsing ${file.name}…`;
    statusBox.classList.remove('hidden');

    try {
      const fd = new FormData();
      fd.append('cv', file);
      const result = await api('/api/candidates/parse-cv', { method: 'POST', body: fd });
      const ext = result.extracted || {};

      if (!$('cand-db-id').value && !$('cand-id').value && result.suggestedCandidateId) {
        $('cand-id').value = result.suggestedCandidateId;
      }
      if (ext.name) $('cand-name').value = ext.name;
      if (ext.platform) $('cand-platform').value = ext.platform;
      if (ext.title) $('cand-title').value = ext.title;
      if (ext.roleLabel) $('cand-role-label').value = ext.roleLabel;
      if (Array.isArray(ext.modules) && ext.modules.length > 0) {
        $('cand-modules').value = ext.modules.join(', ');
      }
      if (ext.experienceYearsMin !== undefined && ext.experienceYearsMin !== null) {
        $('cand-exp-min').value = String(ext.experienceYearsMin);
      }
      if (ext.serviceNowExperience) $('cand-exp-label').value = ext.serviceNowExperience;
      if (ext.availability) $('cand-availability').value = ext.availability;
      if (ext.location) $('cand-location').value = ext.location;
      if (ext.workShift) $('cand-shift').value = ext.workShift;
      if (ext.salaryRange) $('cand-salary-range').value = ext.salaryRange;
      if (Array.isArray(ext.certifications)) $('cand-certs').value = ext.certifications.join(', ');
      if (Array.isArray(ext.roleTags)) $('cand-role-tags').value = ext.roleTags.join(', ');
      if (ext.summary) $('cand-summary').value = ext.summary;
      if (ext.keyProject && Object.keys(ext.keyProject).length > 0) {
        $('cand-key-project').value = JSON.stringify(ext.keyProject);
      }
      if (Array.isArray(ext.businessOutcomes) && ext.businessOutcomes.length > 0) {
        $('cand-business-outcomes').value = JSON.stringify(ext.businessOutcomes);
      }
      if (result.cvFileHash) $('cand-cv-hash').value = result.cvFileHash;

      state.parsedSingleCvFile = file;
      const fmt = result.kind === 'docx' ? 'DOCX' : 'PDF';
      $('cand-pdf-note').textContent = `Ready to attach ${fmt} CV on save: ${result.filename}`;
      $('cand-pdf-note').classList.remove('hidden');

      const messages = [
        `Auto-filled via ${result.extractionMode === 'gemini' ? 'Gemini AI' : 'Offline Heuristic'}.`,
      ];
      if (result.duplicate) {
        messages.push(
          result.duplicateMessage ||
            `This is a duplicate record (${result.duplicate.candidateId} — ${result.duplicate.name}). Please add it or update it manually via the Admin Panel.`,
        );
      }
      if (Array.isArray(result.warnings) && result.warnings.length > 0) {
        messages.push(...result.warnings);
      }
      statusBox.className = result.duplicate
        ? 'alert alert-error'
        : result.warnings?.length
          ? 'alert alert-warn'
          : 'alert';
      statusBox.textContent = messages.join(' • ');
      showToast(
        result.duplicate ? `Duplicate detected: ${result.duplicate.candidateId}` : 'CV parsed — review fields and save',
        Boolean(result.duplicate),
      );
    } catch (err) {
      statusBox.className = 'alert alert-error';
      statusBox.textContent = err.message;
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  const MAX_BULK_FILES = 25;
  const BULK_CONCURRENCY = 2;

  function showCandidatesImportBanner(savedIds, asDraft = false) {
    const banner = $('candidates-import-banner');
    const textEl = $('candidates-import-banner-text');
    if (!banner || !textEl || savedIds.length === 0) return;
    const statusLabel = asDraft ? 'saved as Draft' : 'created and active';
    const previewList = savedIds.slice(0, 12).join(', ');
    const more = savedIds.length > 12 ? ` (+${savedIds.length - 12} more)` : '';
    textEl.textContent = `✅ ${savedIds.length} employee${savedIds.length === 1 ? '' : 's'} ${statusLabel}: ${previewList}${more}`;
    banner.classList.remove('hidden');
  }

  function highlightCreatedCandidates(savedIds) {
    state.recentlyCreatedIds = new Set(savedIds.map((id) => String(id).toUpperCase()));
    window.clearTimeout(highlightCreatedCandidates._timer);
    highlightCreatedCandidates._timer = window.setTimeout(() => {
      state.recentlyCreatedIds.clear();
      document.querySelectorAll('.cand-card-new').forEach((node) => node.classList.remove('cand-card-new'));
    }, 4500);
  }

  function openBulkCvModal() {
    updateAiModeBadge();
    renderBulkCvTable();
    $('bulk-cv-modal').classList.remove('hidden');
  }

  function closeBulkCvModal({ force = false } = {}) {
    if (!force && (state.bulkCv.parsing || state.bulkCv.saving)) {
      if (!window.confirm('Processing is still running. Close the modal anyway?')) return;
    }
    if (!state.bulkCv.parsing && !state.bulkCv.saving && state.bulkCv.rows.length === 0) {
      state.bulkCv.savedHistory = [];
      state.bulkCv.showSaved = false;
    }
    $('bulk-cv-modal').classList.add('hidden');
  }

  function getReadySelectedBulkRows() {
    return state.bulkCv.rows.filter((r) => r.checked && (r.status === 'ready' || r.status === 'duplicate'));
  }

  function renderBulkCvTable() {
    const tbody = $('bulk-cv-tbody');
    const emptyMsg = $('bulk-cv-empty');
    const summaryEl = $('bulk-cv-summary');
    const bannerEl = $('bulk-cv-banner');
    const savedBannerEl = $('bulk-cv-saved-banner');
    const savedBannerTextEl = $('bulk-cv-saved-banner-text');
    const savedListEl = $('bulk-cv-saved-list');
    const toggleSavedBtn = $('btn-bulk-toggle-saved');
    const createBtn = $('btn-bulk-create');
    const cancelBtn = $('btn-bulk-cancel');
    const footerNote = $('bulk-footer-note');

    const rows = state.bulkCv.rows;
    const savedHistory = state.bulkCv.savedHistory;
    tbody.textContent = '';

    // Show persistent summary inside modal whenever some rows saved while others remain.
    if (savedHistory.length > 0) {
      const savedIds = savedHistory.map((item) => item.candidateId).filter(Boolean);
      const previewIds = savedIds.slice(0, 8).join(', ');
      const extra = savedIds.length > 8 ? ` (+${savedIds.length - 8} more)` : '';
      savedBannerTextEl.textContent =
        rows.length > 0
          ? `✅ ${savedHistory.length} saved (${previewIds}${extra}). Review or retry remaining row(s) below.`
          : `✅ ${savedHistory.length} saved (${previewIds}${extra}).`;
      savedBannerEl.classList.remove('hidden');
      toggleSavedBtn.textContent = state.bulkCv.showSaved
        ? 'Hide Saved'
        : `Show Saved (${savedHistory.length})`;
      savedListEl.textContent = '';
      if (state.bulkCv.showSaved) {
        for (const item of savedHistory) {
          savedListEl.appendChild(
            el('span', 'id-chip', `${item.candidateId} — ${item.name || item.filename}`),
          );
        }
        savedListEl.classList.remove('hidden');
      } else {
        savedListEl.classList.add('hidden');
      }
      cancelBtn.textContent = 'Close';
    } else {
      savedBannerEl.classList.add('hidden');
      savedListEl.classList.add('hidden');
      cancelBtn.textContent = 'Cancel';
    }

    if (rows.length === 0) {
      emptyMsg.textContent =
        savedHistory.length > 0
          ? 'All selected CVs have been processed. Click Close or add more files.'
          : 'Add PDF or DOCX CVs to begin automatic extraction.';
      emptyMsg.classList.remove('hidden');
      summaryEl.textContent =
        savedHistory.length > 0
          ? `Pending: 0 • Saved in this session: ${savedHistory.length}`
          : 'No files selected yet.';
      bannerEl.classList.add('hidden');
      createBtn.textContent = 'Create Selected (0)';
      createBtn.disabled = true;
      footerNote.textContent = 'IDs (EMP-XXX) are assigned atomically on save.';
      $('bulk-select-all').checked = false;
      return;
    }

    emptyMsg.classList.add('hidden');
    const counts = { queued: 0, parsing: 0, ready: 0, duplicate: 0, failed: 0 };
    let usedHeuristic = false;
    for (const r of rows) {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.extractionMode === 'heuristic') usedHeuristic = true;
    }
    const savedPart = savedHistory.length > 0 ? ` • Saved: ${savedHistory.length}` : '';
    summaryEl.textContent = `Pending: ${rows.length} • Parsing/Queued: ${counts.parsing + counts.queued} • Ready: ${counts.ready} • Duplicates: ${counts.duplicate} • Failed: ${counts.failed}${savedPart}`;

    if (usedHeuristic && !state.aiExtractionConfigured) {
      bannerEl.textContent =
        'Using offline heuristic parser (GEMINI_API_KEY not set). Please double-check extracted Name, Modules, Experience, and Availability before creating.';
      bannerEl.classList.remove('hidden');
    } else {
      bannerEl.classList.add('hidden');
    }

    const selectable = rows.filter((r) => r.status === 'ready' || r.status === 'duplicate');
    const selected = getReadySelectedBulkRows();
    $('bulk-select-all').checked = selectable.length > 0 && selected.length === selectable.length;
    if (state.bulkCv.saving) {
      const { done, total } = state.bulkCv.saveProgress;
      createBtn.textContent = `Saving ${done} / ${total}…`;
      footerNote.textContent = `Saving ${done} of ${total} employee(s)…`;
    } else {
      createBtn.textContent = `Create Selected (${selected.length})`;
      footerNote.textContent = 'IDs (EMP-XXX) are assigned atomically on save.';
    }
    createBtn.disabled = state.bulkCv.saving || state.bulkCv.parsing || selected.length === 0;

    for (const row of rows) {
      const tr = document.createElement('tr');
      const canEdit = row.status === 'ready' || row.status === 'duplicate';

      // Checkbox
      const tdCheck = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(row.checked);
      cb.disabled = !canEdit || state.bulkCv.saving;
      cb.addEventListener('change', () => {
        row.checked = cb.checked;
        const selCount = getReadySelectedBulkRows().length;
        createBtn.textContent = `Create Selected (${selCount})`;
        createBtn.disabled = state.bulkCv.saving || state.bulkCv.parsing || selCount === 0;
      });
      tdCheck.appendChild(cb);
      tr.appendChild(tdCheck);

      // File & Status
      const tdFile = document.createElement('td');
      const fileCell = el('div', 'bulk-file-cell');
      fileCell.appendChild(el('strong', '', row.file.name));
      const pillVariant =
        row.status === 'ready' || row.status === 'saved'
          ? 'pill-ok'
          : row.status === 'duplicate' || row.status === 'parsing'
            ? 'pill-warn'
            : row.status === 'failed'
              ? 'pill-err'
              : 'pill-muted';
      const label =
        row.status === 'saved' && row.savedCandidateId
          ? `Saved (${row.savedCandidateId})`
          : row.status === 'duplicate' && row.duplicateLabel
            ? `Duplicate (${row.duplicateLabel})`
            : row.status.toUpperCase();
      fileCell.appendChild(el('span', `pill ${pillVariant}`, label));
      if (row.error) {
        fileCell.appendChild(el('div', 'bulk-err-text', row.error));
      } else if (row.warnings?.length) {
        fileCell.appendChild(el('div', 'bulk-warn-text', row.warnings.slice(0, 2).join(' • ')));
      }
      tdFile.appendChild(fileCell);
      tr.appendChild(tdFile);

      const makeInput = (field, type = 'text', placeholder = '') => {
        const td = document.createElement('td');
        const input = document.createElement('input');
        input.type = type;
        if (type === 'number') {
          input.min = '0';
          input.max = '60';
          input.step = '1';
        }
        input.value = row.data[field] ?? '';
        input.placeholder = placeholder;
        input.disabled = !canEdit || state.bulkCv.saving;
        input.addEventListener('input', () => {
          row.data[field] = type === 'number' ? Number(input.value || 0) : input.value;
        });
        td.appendChild(input);
        return td;
      };

      tr.appendChild(makeInput('name', 'text', 'Full Name'));

      const tdPlat = document.createElement('td');
      const platSel = document.createElement('select');
      for (const optVal of ['ServiceNow', 'Ivanti']) {
        const opt = el('option', '', optVal);
        opt.value = optVal;
        platSel.appendChild(opt);
      }
      platSel.value = row.data.platform === 'Ivanti' ? 'Ivanti' : 'ServiceNow';
      platSel.disabled = !canEdit || state.bulkCv.saving;
      platSel.addEventListener('change', () => {
        row.data.platform = platSel.value;
      });
      tdPlat.appendChild(platSel);
      tr.appendChild(tdPlat);

      tr.appendChild(makeInput('modules', 'text', 'ITSM, IRM'));
      tr.appendChild(makeInput('experienceYearsMin', 'number', '5'));
      tr.appendChild(makeInput('title', 'text', 'Specialty'));
      tr.appendChild(makeInput('certifications', 'text', 'CSA, CAD'));
      tr.appendChild(makeInput('availability', 'text', 'Immediate'));
      tr.appendChild(makeInput('location', 'text', 'Remote'));

      // Actions
      const tdAct = document.createElement('td');
      const actWrap = el('div', 'actions-row');
      actWrap.style.gap = '4px';
      if (canEdit) {
        const prevBtn = el('button', 'btn btn-ghost btn-sm', 'Preview');
        prevBtn.type = 'button';
        prevBtn.addEventListener('click', () => {
          previewSnapshotFromPayload(
            {
              candidateId: 'AUTO',
              name: row.data.name || 'Candidate',
              platform: row.data.platform || 'ServiceNow',
              title: row.data.title || '',
              roleLabel: row.data.roleLabel || '',
              modules: row.data.modules || '',
              experienceYearsMin: Number(row.data.experienceYearsMin || 0),
              serviceNowExperience: row.data.serviceNowExperience || `${Number(row.data.experienceYearsMin || 0)}+ Years`,
              itExperience: row.data.itExperience || `${Number(row.data.experienceYearsMin || 0)}+ Years`,
              availability: row.data.availability || '',
              location: row.data.location || '',
              workShift: row.data.workShift || '',
              certifications: row.data.certifications || '',
              summary: row.data.summary || '',
              keyProject: row.data.keyProject,
              businessOutcomes: row.data.businessOutcomes,
            },
            `Snapshot Preview — ${row.data.name || row.file.name}`,
          );
        });
        actWrap.appendChild(prevBtn);
      }
      if (row.status === 'failed') {
        const retryBtn = el('button', 'btn btn-ghost btn-sm', 'Retry');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => {
          row.status = 'queued';
          row.error = '';
          renderBulkCvTable();
          runBulkParseQueue();
        });
        actWrap.appendChild(retryBtn);
      }
      if (row.status !== 'parsing' && row.status !== 'saved' && !state.bulkCv.saving) {
        const rmBtn = el('button', 'btn btn-danger btn-sm', '✕');
        rmBtn.type = 'button';
        rmBtn.title = 'Remove';
        rmBtn.addEventListener('click', () => {
          state.bulkCv.rows = state.bulkCv.rows.filter((r) => r.id !== row.id);
          renderBulkCvTable();
        });
        actWrap.appendChild(rmBtn);
      }
      tdAct.appendChild(actWrap);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  }

  function addFilesToBulkQueue(fileList) {
    const incoming = Array.from(fileList || []).filter((f) => {
      const lower = String(f.name || '').toLowerCase();
      return lower.endsWith('.pdf') || lower.endsWith('.docx');
    });
    if (incoming.length === 0) {
      showToast('Please select PDF or DOCX files only.', true);
      return;
    }
    const available = Math.max(0, MAX_BULK_FILES - state.bulkCv.rows.length);
    if (available === 0) {
      showToast(`Maximum ${MAX_BULK_FILES} files per batch.`, true);
      return;
    }
    const toAdd = incoming.slice(0, available);
    if (incoming.length > available) {
      showToast(`Added first ${available} file(s); batch limit is ${MAX_BULK_FILES}.`, true);
    }
    for (const file of toAdd) {
      state.bulkCv.rows.push({
        id: state.bulkCv.nextLocalId++,
        file,
        status: 'queued',
        checked: false,
        error: '',
        warnings: [],
        extractionMode: '',
        cvFileHash: '',
        duplicateLabel: '',
        savedCandidateId: '',
        data: {
          name: '',
          platform: 'ServiceNow',
          title: '',
          roleLabel: '',
          roleTags: '',
          modules: '',
          experienceYearsMin: 0,
          serviceNowExperience: '',
          itExperience: '',
          availability: '',
          location: '',
          workShift: '',
          salaryRange: '',
          certifications: '',
          summary: '',
          keyProject: undefined,
          businessOutcomes: undefined,
        },
      });
    }
    renderBulkCvTable();
    runBulkParseQueue();
  }

  async function runBulkParseQueue() {
    if (state.bulkCv.parsing) return;
    state.bulkCv.parsing = true;
    renderBulkCvTable();

    const seenBatchHashes = new Map();
    for (const r of state.bulkCv.rows) {
      if (r.cvFileHash && (r.status === 'ready' || r.status === 'duplicate' || r.status === 'saved')) {
        seenBatchHashes.set(r.cvFileHash, r.file.name);
      }
    }

    const worker = async () => {
      while (true) {
        const nextRow = state.bulkCv.rows.find((r) => r.status === 'queued');
        if (!nextRow) break;
        nextRow.status = 'parsing';
        nextRow.error = '';
        renderBulkCvTable();

        try {
          const fd = new FormData();
          fd.append('cv', nextRow.file);
          const result = await api('/api/candidates/parse-cv', { method: 'POST', body: fd });
          const ext = result.extracted || {};
          nextRow.extractionMode = result.extractionMode || '';
          nextRow.cvFileHash = result.cvFileHash || '';
          nextRow.warnings = Array.isArray(result.warnings)
            ? result.warnings.filter((w) => !w.startsWith('Parsed with offline heuristic'))
            : [];
          nextRow.data = {
            name: ext.name || '',
            platform: ext.platform === 'Ivanti' ? 'Ivanti' : 'ServiceNow',
            title: ext.title || '',
            roleLabel: ext.roleLabel || '',
            roleTags: Array.isArray(ext.roleTags) ? ext.roleTags.join(', ') : '',
            modules: Array.isArray(ext.modules) ? ext.modules.join(', ') : '',
            experienceYearsMin: Number(ext.experienceYearsMin || 0),
            serviceNowExperience: ext.serviceNowExperience || '',
            itExperience: ext.itExperience || '',
            availability: ext.availability || '',
            location: ext.location || '',
            workShift: ext.workShift || '',
            salaryRange: ext.salaryRange || '',
            certifications: Array.isArray(ext.certifications) ? ext.certifications.join(', ') : '',
            summary: ext.summary || '',
            keyProject: ext.keyProject,
            businessOutcomes: ext.businessOutcomes,
          };

          const batchDup = nextRow.cvFileHash ? seenBatchHashes.get(nextRow.cvFileHash) : null;
          const normName = String(nextRow.data.name || '')
            .toLowerCase()
            .replace(/^(?:mr|mrs|ms|miss|dr|prof|er)\.?\s+/i, '')
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          const normMods = new Set(
            nextRow.data.modules
              .split(',')
              .map((m) => m.trim().toLowerCase())
              .filter(Boolean),
          );
          const batchDataDup =
            !result.duplicate && !batchDup && normName.length >= 2
              ? state.bulkCv.rows.find((other) => {
                  if (other.id === nextRow.id) return false;
                  if (other.status !== 'ready' && other.status !== 'duplicate') return false;
                  const oName = String(other.data?.name || '')
                    .toLowerCase()
                    .replace(/^(?:mr|mrs|ms|miss|dr|prof|er)\.?\s+/i, '')
                    .replace(/[^a-z0-9\s]/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                  if (!oName || oName !== normName) return false;
                  if ((other.data?.platform || 'ServiceNow').toLowerCase() !== (nextRow.data.platform || 'ServiceNow').toLowerCase()) {
                    return false;
                  }
                  const oMods = new Set(
                    String(other.data?.modules || '')
                      .split(',')
                      .map((m) => m.trim().toLowerCase())
                      .filter(Boolean),
                  );
                  for (const m of normMods) {
                    if (oMods.has(m)) return true;
                  }
                  const oExp = Number(other.data?.experienceYearsMin || 0);
                  const nExp = Number(nextRow.data.experienceYearsMin || 0);
                  return nExp > 0 && oExp > 0 && Math.abs(oExp - nExp) <= 1;
                })
              : null;

          if (result.duplicate) {
            nextRow.status = 'duplicate';
            nextRow.duplicateLabel = `${result.duplicate.candidateId}`;
            nextRow.checked = false;
            nextRow.warnings.unshift(
              result.duplicateMessage ||
                `This is a duplicate record (${result.duplicate.candidateId} — ${result.duplicate.name}). Please add it or update it manually via the Admin Panel.`,
            );
          } else if (batchDup) {
            nextRow.status = 'duplicate';
            nextRow.duplicateLabel = 'batch dup';
            nextRow.checked = false;
            nextRow.warnings.unshift(`Duplicate file in this batch (same as ${batchDup})`);
          } else if (batchDataDup) {
            nextRow.status = 'duplicate';
            nextRow.duplicateLabel = 'batch dup';
            nextRow.checked = false;
            nextRow.warnings.unshift(`Duplicate employee details in this batch (same as ${batchDataDup.file.name})`);
          } else {
            nextRow.status = 'ready';
            nextRow.checked = Boolean(nextRow.data.name && nextRow.data.modules.trim());
            if (nextRow.cvFileHash) seenBatchHashes.set(nextRow.cvFileHash, nextRow.file.name);
          }
        } catch (err) {
          nextRow.status = 'failed';
          nextRow.checked = false;
          nextRow.error = err.message || 'Parse failed';
        }
        renderBulkCvTable();
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(BULK_CONCURRENCY, Math.max(1, state.bulkCv.rows.length)) }, () =>
          worker(),
        ),
      );
    } finally {
      state.bulkCv.parsing = false;
      renderBulkCvTable();
    }
  }

  async function saveSelectedBulkRows() {
    const targets = getReadySelectedBulkRows();
    if (targets.length === 0) return;

    const asDraft = $('bulk-save-draft').checked;
    state.bulkCv.saving = true;
    state.bulkCv.saveProgress = { done: 0, total: targets.length };
    renderBulkCvTable();

    const newlySavedIds = [];
    let failedCount = 0;
    const pending = [...targets];

    const worker = async () => {
      while (pending.length > 0) {
        const row = pending.shift();
        if (!row) break;

        if (!row.data.name.trim() || !row.data.modules.trim()) {
          row.status = 'failed';
          row.checked = false;
          row.error = 'Name and at least 1 Module are required.';
          failedCount += 1;
          state.bulkCv.saveProgress.done += 1;
          renderBulkCvTable();
          continue;
        }

        try {
          const fd = new FormData();
          fd.append('candidateId', 'AUTO');
          fd.append('name', row.data.name.trim());
          fd.append('platform', row.data.platform || 'ServiceNow');
          fd.append('title', row.data.title.trim());
          fd.append('roleLabel', row.data.roleLabel.trim());
          fd.append('roleTags', row.data.roleTags.trim());
          fd.append('modules', row.data.modules.trim());
          fd.append('experienceYearsMin', String(Number(row.data.experienceYearsMin || 0)));
          fd.append(
            'serviceNowExperience',
            row.data.serviceNowExperience.trim() || `${Number(row.data.experienceYearsMin || 0)}+ Years`,
          );
          fd.append('itExperience', row.data.itExperience.trim());
          fd.append('availability', row.data.availability.trim());
          fd.append('location', row.data.location.trim());
          fd.append('workShift', row.data.workShift.trim());
          fd.append('salaryRange', row.data.salaryRange.trim());
          fd.append('certifications', row.data.certifications.trim());
          fd.append('summary', row.data.summary.trim());
          fd.append('active', String(!asDraft));
          fd.append('reviewStatus', asDraft ? 'PENDING_REVIEW' : 'APPROVED');
          if (row.cvFileHash) fd.append('cvFileHash', row.cvFileHash);
          if (row.data.keyProject) fd.append('keyProject', JSON.stringify(row.data.keyProject));
          if (Array.isArray(row.data.businessOutcomes) && row.data.businessOutcomes.length > 0) {
            fd.append('businessOutcomes', JSON.stringify(row.data.businessOutcomes));
          }
          fd.append('cvPdf', row.file);

          const res = await api('/api/candidates', { method: 'POST', body: fd });
          const createdId = res.candidate?.candidateId || 'Created';
          newlySavedIds.push(createdId);
          state.bulkCv.savedHistory.push({
            candidateId: createdId,
            name: row.data.name.trim(),
            filename: row.file.name,
          });
          // Remove saved row from editable staging table so only remaining/failed rows stay visible.
          state.bulkCv.rows = state.bulkCv.rows.filter((r) => r.id !== row.id);
        } catch (err) {
          row.status = 'failed';
          row.checked = false;
          row.error = err.message || 'Save failed';
          failedCount += 1;
        }
        state.bulkCv.saveProgress.done += 1;
        renderBulkCvTable();
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(BULK_CONCURRENCY, pending.length) }, () => worker()),
      );

      if (newlySavedIds.length > 0) {
        highlightCreatedCandidates(newlySavedIds);
      }
      await refreshCandidates();

      const allComplete = state.bulkCv.rows.length === 0 && failedCount === 0 && newlySavedIds.length > 0;
      if (allComplete) {
        state.bulkCv.savedHistory = [];
        state.bulkCv.showSaved = false;
        showCandidatesImportBanner(newlySavedIds, asDraft);
        showToast(`${newlySavedIds.length} employee${newlySavedIds.length === 1 ? '' : 's'} created successfully!`);
        state.bulkCv.saving = false;
        closeBulkCvModal({ force: true });
        const firstNewCard = document.querySelector('.cand-card-new');
        if (firstNewCard) {
          firstNewCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        return;
      }

      if (newlySavedIds.length > 0) {
        showCandidatesImportBanner(newlySavedIds, asDraft);
      }
      showToast(
        `Bulk import finished: ${newlySavedIds.length} created${failedCount ? `, ${failedCount} failed` : ''}.`,
        failedCount > 0 && newlySavedIds.length === 0,
      );
    } finally {
      state.bulkCv.saving = false;
      renderBulkCvTable();
    }
  }

  function syncMaskPolicyForm(policy) {
    const p = policy || state.marketMaskPolicy || {};
    $('mask-name-mode').value = p.nameMode || 'FIRST_ONLY';
    $('mask-hide-contact').checked = p.hideContactInfo !== false;
    $('mask-hide-location').checked = Boolean(p.hideLocation);
    $('mask-hide-shift').checked = Boolean(p.hideWorkShift);
    $('mask-hide-client-loc').checked = p.hideClientLocation !== false;
    $('mask-hide-salary').checked = p.hideSalaryRange !== false;
    $('mask-hide-filename').checked = p.hideOriginalFilename !== false;
  }

  function updateCvViewButtons() {
    const mode = state.cvViewMode || 'all';
    const setActive = (id, active) => {
      const btn = $(id);
      if (!btn) return;
      btn.className = `btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`;
    };
    setActive('btn-cv-view-all', mode === 'all');
    setActive('btn-cv-view-internal', mode === 'internal');
    setActive('btn-cv-view-market', mode === 'market');
    const hint = $('cv-view-hint');
    if (hint) {
      hint.textContent =
        mode === 'market'
          ? 'Showing exact Market (masked) view sent to WhatsApp & email clients. Internal contacts & raw CVs are hidden.'
          : mode === 'internal'
            ? 'Showing full Internal HR view (unmasked name, internal contact info, salary, and original uploaded CV).'
            : 'Every employee has both an Internal full profile and a Market masked profile (sent to WhatsApp & email clients).';
    }
  }

  async function refreshCandidates() {
    const container = $('candidates-list');
    updateCvViewButtons();
    const isMarketView = state.cvViewMode === 'market';
    const qs = isMarketView ? '?view=market' : '';
    let data;
    try {
      data = await api(`/api/candidates${qs}`);
    } catch (err) {
      container.textContent = '';
      container.appendChild(el('p', 'muted', err.message));
      return;
    }

    state.candidates = data.candidates || [];
    state.aiExtractionConfigured = Boolean(data.aiExtractionConfigured);
    if (data.marketMaskPolicy) {
      state.marketMaskPolicy = data.marketMaskPolicy;
      syncMaskPolicyForm(data.marketMaskPolicy);
    }
    updateAiModeBadge();
    container.textContent = '';

    if (state.candidates.length === 0) {
      container.appendChild(
        el('p', 'muted', 'No employee profiles yet. Click "+ Add Employee", "Bulk Upload CVs", or run `npm run seed`.'),
      );
      return;
    }

    const snapVersion = Date.now();
    for (const c of state.candidates) {
      const card = el(
        'article',
        state.recentlyCreatedIds.has(String(c.candidateId || '').toUpperCase())
          ? 'cand-card cand-card-new'
          : 'cand-card',
      );
      const thumbWrap = el('div', 'cand-thumb-wrap');
      const img = el('img', 'cand-thumb');
      if (isMarketView) {
        img.src = `/api/candidates/${encodeURIComponent(c._id)}/snapshot.png?view=market&t=${snapVersion}`;
        img.alt = `${c.candidateId} masked market snapshot`;
        thumbWrap.appendChild(img);
        thumbWrap.appendChild(el('span', 'cand-snap-badge auto', 'Market Masked'));
      } else if (c.cvImageUrl) {
        img.src = c.cvImageUrl;
        img.alt = `${c.candidateId} uploaded snapshot`;
        thumbWrap.appendChild(img);
        thumbWrap.appendChild(el('span', 'cand-snap-badge', 'Internal Snapshot'));
      } else {
        img.src = `/api/candidates/${encodeURIComponent(c._id)}/snapshot.png?t=${snapVersion}`;
        img.alt = `${c.candidateId} auto-generated snapshot`;
        thumbWrap.appendChild(img);
        thumbWrap.appendChild(el('span', 'cand-snap-badge auto', 'Auto Snapshot'));
      }
      thumbWrap.style.cursor = 'pointer';
      thumbWrap.addEventListener('click', () => {
        openSnapshotPreviewModal({
          title: `${c.candidateId} — ${c.name}${isMarketView ? ' (Market Masked)' : ''}`,
          subtitle: isMarketView
            ? 'Exact Market-masked snapshot PNG sent to WhatsApp clients.'
            : c.cvImageUrl
              ? 'Uploaded internal snapshot image (never sent directly to Market clients).'
              : 'Auto-generated snapshot PNG.',
          imageUrl: img.src,
        });
      });
      card.appendChild(thumbWrap);

      const body = el('div', 'cand-body');
      const top = el('div', 'cand-top');
      top.appendChild(el('strong', '', `${c.candidateId} — ${c.name}`));
      const pillGroup = el('div', 'actions-row');
      pillGroup.style.gap = '4px';
      pillGroup.appendChild(
        el(
          'span',
          `pill ${isMarketView ? 'pill-warn' : 'pill-muted'}`,
          isMarketView ? 'Market' : state.cvViewMode === 'internal' ? 'Internal' : 'Internal + Market',
        ),
      );
      if (c.reviewStatus === 'PENDING_REVIEW') {
        pillGroup.appendChild(el('span', 'pill pill-warn', 'Draft'));
      }
      pillGroup.appendChild(
        el('span', `pill ${c.active !== false ? 'pill-ok' : 'pill-muted'}`, c.active !== false ? 'Active' : 'Hidden'),
      );
      top.appendChild(pillGroup);
      body.appendChild(top);
      body.appendChild(
        el(
          'div',
          'muted',
          `${c.platform || 'ServiceNow'} • ${c.title || c.roleLabel || 'Specialist'} • ${c.serviceNowExperience || `${c.experienceYearsMin}+ yrs`}`,
        ),
      );
      body.appendChild(el('div', '', `Modules: ${(c.modules || []).join(', ') || '—'}`));
      body.appendChild(el('div', 'muted', `Availability: ${c.availability || '—'} | ${c.location || '—'}`));
      if (c.certifications?.length) {
        body.appendChild(el('div', 'muted', `Certs: ${c.certifications.join(', ')}`));
      }
      if (!isMarketView && (c.contactPhone || c.contactEmail || c.linkedinUrl)) {
        const contacts = [c.contactPhone, c.contactEmail, c.linkedinUrl ? 'LinkedIn' : ''].filter(Boolean).join(' • ');
        body.appendChild(el('div', 'muted', `Internal Contact: ${contacts}`));
      }
      if (c.salaryRange) {
        body.appendChild(
          el('div', 'muted', `Salary${isMarketView ? ' (policy allows)' : ' (Internal)'}: ${c.salaryRange}`),
        );
      }
      if (!isMarketView && c.cvPdfUrl) {
        const fmt = isDocxCandidate(c) ? 'DOCX' : 'PDF';
        body.appendChild(el('div', '', `Internal CV (${fmt}): ${c.cvPdfFilename || `Attached ${fmt}`}`));
      }
      if (isMarketView || state.cvViewMode === 'all') {
        const maskedLabel = c.hasCustomMaskedCv || c.maskedCvPdfUrl
          ? `Market CV: Custom Masked (${c.cvPdfFilename || c.maskedCvPdfFilename || 'uploaded'})`
          : 'Market CV: Auto-generated zero-PII PDF';
        body.appendChild(el('div', 'muted', maskedLabel));
      }
      card.appendChild(body);

      const actions = el('div', 'cand-actions');
      actions.style.flexWrap = 'wrap';
      if (!isMarketView && (c.reviewStatus === 'PENDING_REVIEW' || c.active === false)) {
        const approveBtn = el('button', 'btn btn-primary btn-sm', 'Approve');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', async () => {
          try {
            await api(`/api/candidates/${encodeURIComponent(c._id)}/approve`, { method: 'POST' });
            showToast(`Approved ${c.candidateId} — now Active`);
           // await responseForDmApprovalStatus(c._id); // Refresh approval status for this candidate
            await refreshCandidates();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        actions.appendChild(approveBtn);
      }

      const maskedPdfLink = el('a', 'btn btn-ghost btn-sm', 'Masked PDF');
      maskedPdfLink.href = `/api/candidates/${encodeURIComponent(c._id)}/masked-cv.pdf?t=${snapVersion}`;
      maskedPdfLink.target = '_blank';
      maskedPdfLink.rel = 'noopener noreferrer';
      actions.appendChild(maskedPdfLink);

      if (state.cvViewMode === 'all') {
        const marketSnapBtn = el('button', 'btn btn-ghost btn-sm', 'Market Preview');
        marketSnapBtn.type = 'button';
        marketSnapBtn.addEventListener('click', () => {
          openSnapshotPreviewModal({
            title: `${c.candidateId} — Market Masked Preview`,
            subtitle: 'Exact Market-masked snapshot PNG sent to WhatsApp clients.',
            imageUrl: `/api/candidates/${encodeURIComponent(c._id)}/snapshot.png?view=market&t=${Date.now()}`,
          });
        });
        actions.appendChild(marketSnapBtn);
      }

      const editBtn = el('button', 'btn btn-ghost btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', async () => {
        if (isMarketView) {
          // Always open Edit modal with full Internal record (never overwrite DB with masked fields!).
          try {
            const full = await api('/api/candidates?view=internal');
            const realDoc = (full.candidates || []).find((x) => x._id === c._id);
            if (realDoc) {
              openCandidateForm(realDoc);
              return;
            }
          } catch (err) {
            showToast(err.message, true);
            return;
          }
        }
        openCandidateForm(c);
      });

      const delBtn = el('button', 'btn btn-danger btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete ${c.candidateId} (${c.name})?`)) return;
        try {
          await api(`/api/candidates/${encodeURIComponent(c._id)}`, { method: 'DELETE' });
          showToast(`Deleted ${c.candidateId}`);
          await refreshCandidates();
        } catch (err) {
          showToast(err.message, true);
        }
      });

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);

      if (c.cvImageUrl) {
        const viewLink = el('a', 'btn btn-ghost btn-sm', 'Open Image');
        viewLink.href = c.cvImageUrl;
        viewLink.target = '_blank';
        viewLink.rel = 'noopener noreferrer';
        actions.appendChild(viewLink);
      }
      if (c.cvPdfUrl) {
        const fmt = isDocxCandidate(c) ? 'DOCX' : 'PDF';
        const pdfLink = el('a', 'btn btn-ghost btn-sm', `Open ${fmt} CV`);
        pdfLink.href = c.cvPdfUrl;
        pdfLink.target = '_blank';
        pdfLink.rel = 'noopener noreferrer';
        actions.appendChild(pdfLink);
      }

      card.appendChild(actions);
      container.appendChild(card);
    }
  }

  function getFilteredPickerCandidates() {
    const q = $('emp-picker-search').value.trim().toLowerCase();
    const modFilter = state.picker.moduleFilter;
    const platFilter = $('emp-picker-platform').value;
    const minExp = Number($('emp-picker-exp').value || 0);

    return state.candidates.filter((c) => {
      const candPlatform = String(c.platform || 'ServiceNow').trim().toLowerCase();
      if (platFilter !== 'ALL' && candPlatform !== platFilter.toLowerCase()) {
        return false;
      }
      if (minExp > 0 && Number(c.experienceYearsMin || 0) < minExp) {
        return false;
      }
      const mods = (c.modules || []).map((m) => String(m).toLowerCase());
      if (modFilter !== 'ALL' && !mods.includes(modFilter.toLowerCase())) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        c.candidateId,
        c.name,
        c.platform || 'ServiceNow',
        c.title,
        c.roleLabel,
        ...(c.modules || []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }

  function renderPickerPlatformOptions() {
    const select = $('emp-picker-platform');
    const prev = select.value || 'ALL';
    const unique = new Map([
      ['servicenow', 'ServiceNow'],
      ['ivanti', 'Ivanti'],
    ]);
    for (const c of state.candidates) {
      const p = String(c.platform || '').trim();
      if (p && !unique.has(p.toLowerCase())) {
        unique.set(p.toLowerCase(), p);
      }
    }
    select.textContent = '';
    const allOpt = el('option', '', 'All Platforms');
    allOpt.value = 'ALL';
    select.appendChild(allOpt);
    for (const label of unique.values()) {
      const opt = el('option', '', label);
      opt.value = label;
      select.appendChild(opt);
    }
    select.value = [...select.options].some((o) => o.value === prev) ? prev : 'ALL';
  }

  function renderPickerModules() {
    const container = $('emp-picker-modules');
    container.textContent = '';
    const uniqueMods = new Map();
    for (const c of state.candidates) {
      for (const m of c.modules || []) {
        const clean = String(m).trim();
        if (clean && !uniqueMods.has(clean.toLowerCase())) {
          uniqueMods.set(clean.toLowerCase(), clean);
        }
      }
    }
    const items = ['ALL', ...uniqueMods.values()];
    for (const label of items) {
      const chip = el(
        'button',
        `filter-chip ${state.picker.moduleFilter === label ? 'active' : ''}`,
        label === 'ALL' ? 'All Modules' : label,
      );
      chip.type = 'button';
      chip.addEventListener('click', () => {
        state.picker.moduleFilter = label;
        renderPickerModules();
        renderPickerList();
      });
      container.appendChild(chip);
    }
  }

  function updatePickerCount() {
    $('emp-picker-count').textContent = `Selected: ${state.picker.selected.size} / ${state.candidates.length}`;
  }

  function renderPickerList() {
    const listEl = $('emp-picker-list');
    listEl.textContent = '';
    const rows = getFilteredPickerCandidates();
    updatePickerCount();

    if (rows.length === 0) {
      listEl.appendChild(el('p', 'muted center-pad', 'No employees match the current filter.'));
      return;
    }

    for (const c of rows) {
      const id = String(c.candidateId).toUpperCase();
      const row = el('label', 'picker-row');
      const left = el('div', 'picker-row-left');

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state.picker.selected.has(id);
      cb.addEventListener('change', () => {
        if (cb.checked) state.picker.selected.add(id);
        else state.picker.selected.delete(id);
        updatePickerCount();
      });

      const meta = el('div', 'picker-meta');
      meta.appendChild(el('strong', '', `${c.candidateId} — ${c.name}`));
      meta.appendChild(
        el(
          'span',
          'muted',
          `${c.platform || 'ServiceNow'} • ${c.title || c.roleLabel || 'Specialist'} • ${(c.modules || []).join(', ') || '—'} • ${c.serviceNowExperience || `${c.experienceYearsMin}+ yrs`}`,
        ),
      );

      left.appendChild(cb);
      left.appendChild(meta);
      row.appendChild(left);
      row.appendChild(
        el(
          'span',
          `pill ${c.active !== false ? 'pill-ok' : 'pill-muted'}`,
          c.active !== false ? 'Active' : 'Hidden',
        ),
      );
      listEl.appendChild(row);
    }
  }

  function openEmployeePicker({ groupName, initialIds, onApply }) {
    state.picker.selected = new Set((initialIds || []).map((id) => String(id).toUpperCase()));
    state.picker.moduleFilter = 'ALL';
    state.picker.onApply = onApply;
    $('emp-picker-title').textContent = `Assign Employees — ${groupName || 'Group'}`;
    $('emp-picker-subtitle').textContent =
      'Filter by platform (ServiceNow / Ivanti), experience years, or module — then click Select Visible.';
    $('emp-picker-search').value = '';
    $('emp-picker-platform').value = 'ALL';
    $('emp-picker-exp').value = '0';
    renderPickerPlatformOptions();
    renderPickerModules();
    renderPickerList();
    $('emp-picker-modal').classList.remove('hidden');
    $('emp-picker-search').focus();
  }

  function closeEmployeePicker() {
    $('emp-picker-modal').classList.add('hidden');
    state.picker.onApply = null;
  }

  function renderAssignedChips(chipsEl, ids) {
    chipsEl.textContent = '';
    if (!ids.length) {
      chipsEl.appendChild(el('span', 'muted', '0 employees selected (group will show no profiles until assigned)'));
      return;
    }
    const maxPreview = 6;
    for (const id of ids.slice(0, maxPreview)) {
      chipsEl.appendChild(el('span', 'id-chip', id));
    }
    if (ids.length > maxPreview) {
      chipsEl.appendChild(el('span', 'muted', `+${ids.length - maxPreview} more`));
    }
  }

  function renderSpokespersonGroupPicker(spId = '') {
    const picker = $('sp-groups-picker');
    const empty = $('sp-groups-empty');
    picker.textContent = '';

    // Never show the internal HR / CV Intake group in spokesperson attachments.
    const clientGroups = (Array.isArray(state.groups) ? state.groups : []).filter(
      (g) => g.mode !== 'intake',
    );
    if (clientGroups.length === 0) {
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    for (const g of clientGroups) {
      const label = el('label', 'checkbox-row');
      label.style.padding = '6px 10px';
      label.style.border = '1px solid #d0d7de';
      label.style.borderRadius = '8px';
      label.style.cursor = 'pointer';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = g.jid;
      cb.checked = Boolean(spId && String(g.spokespersonId || '') === String(spId));
      label.appendChild(cb);
      label.appendChild(el('span', '', g.name || 'Unnamed Group'));
      if (g.size) {
        label.appendChild(el('span', 'muted', ` (${g.size})`));
      }
      picker.appendChild(label);
    }
  }

  function openSpokespersonForm(sp = null) {
    $('sp-form-error').classList.add('hidden');
    $('spokesperson-form').reset();
    if (sp) {
      $('sp-db-id').value = sp._id;
      $('sp-name').value = sp.name || '';
      $('sp-email').value = sp.email || '';
      $('sp-phone').value = sp.phone || '';
      $('sp-active').checked = sp.active !== false;
      renderSpokespersonGroupPicker(sp._id);
    } else {
      $('sp-db-id').value = '';
      $('sp-active').checked = true;
      renderSpokespersonGroupPicker('');
    }
    $('spokesperson-form').classList.remove('hidden');
  }

  function closeSpokespersonForm() {
    $('spokesperson-form').classList.add('hidden');
    $('spokesperson-form').reset();
    $('sp-form-error').classList.add('hidden');
  }

  async function refreshSpokespeople() {
    const container = $('spokespeople-list');
    try {
      const data = await api('/api/spokespeople');
      state.spokespeople = data.spokespeople || [];
    } catch (err) {
      container.textContent = '';
      container.appendChild(el('p', 'muted', err.message));
      return;
    }

    container.textContent = '';
    if (state.spokespeople.length === 0) {
      container.appendChild(
        el('p', 'muted', 'No spokespeople added yet. Add one to route group emails TO them with clients in CC.'),
      );
      return;
    }

    for (const sp of state.spokespeople) {
      const row = el('div', 'assigned-summary-bar');
      row.style.marginBottom = '8px';
      const info = el('div', '');
      info.appendChild(el('strong', '', sp.name));
      info.appendChild(el('span', 'muted', ` — ${sp.email}${sp.phone ? ` • ${sp.phone}` : ''}`));
      const meta = el('div', 'actions-row');
      const attached = Array.isArray(sp.assignedGroups) ? sp.assignedGroups : [];
      if (attached.length > 0) {
        for (const ag of attached) {
          meta.appendChild(el('span', 'pill pill-ok', ag.name || 'Unnamed Group'));
        }
      } else {
        meta.appendChild(el('span', 'pill pill-muted', 'No groups'));
      }
      if (sp.active === false) {
        meta.appendChild(el('span', 'pill pill-muted', 'Inactive'));
      }
      const editBtn = el('button', 'btn btn-ghost btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openSpokespersonForm(sp));
      const delBtn = el('button', 'btn btn-danger btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete spokesperson ${sp.name}? Attached groups will be unassigned.`)) return;
        try {
          await api(`/api/spokespeople/${encodeURIComponent(sp._id)}`, { method: 'DELETE' });
          showToast(`Deleted spokesperson ${sp.name}`);
          await refreshGroups();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      meta.appendChild(editBtn);
      meta.appendChild(delBtn);
      row.appendChild(info);
      row.appendChild(meta);
      container.appendChild(row);
    }
  }

  async function refreshGroups({ force = false } = {}) {
    const listEl = $('groups-list');
    const noteEl = $('groups-status-note');
    noteEl.classList.add('hidden');

    if (state.candidates.length === 0) {
      await refreshCandidates().catch(() => {});
    }
    await refreshSpokespeople();

    let data;
    try {
      data = await api(`/api/groups${force ? '?refresh=1' : ''}`);
    } catch (err) {
      listEl.textContent = '';
      noteEl.className = 'alert alert-error';
      noteEl.textContent = err.message;
      noteEl.classList.remove('hidden');
      return;
    }

    const warnings = [];
    if (!data.whatsappConnected) {
      warnings.push('Connect WhatsApp via QR to view and manage groups for that account.');
    }
    if (!data.mailerConfigured) {
      warnings.push(
        'Email sending is not configured yet (set EMAIL_RELAY_URL & EMAIL_RELAY_SECRET, or Hostinger SMTP_USER & SMTP_PASS).',
      );
    }
    if (data.fetchError) {
      warnings.push(`Could not refresh live groups: ${data.fetchError}`);
    }
    if (warnings.length > 0) {
      noteEl.className = 'alert alert-warn';
      noteEl.textContent = warnings.join(' ');
      noteEl.classList.remove('hidden');
    }

    $('common-group-menu-input').value = data.groupMenuMessage || '';

    const groups = data.groups || [];
    state.groups = groups;
    const intakeGroup = groups.find((g) => g.mode === 'intake') || null;
    const clientGroups = groups.filter((g) => g.mode !== 'intake');

    renderHrIntakePanel(intakeGroup);

    listEl.textContent = '';
    if (clientGroups.length === 0) {
      listEl.appendChild(
        el(
          'p',
          'muted',
          intakeGroup
            ? 'No client-facing groups left. All other WhatsApp groups will appear here.'
            : 'No WhatsApp groups found yet. Connect WhatsApp and click "Refresh Groups".',
        ),
      );
      return;
    }

    for (const g of clientGroups) {
      let selectedIds = [...new Set((g.assignedCandidateIds || []).map((id) => String(id).toUpperCase()))];
      const isExpanded = state.expandedGroups.has(g.jid);

      const card = el('article', 'card group-card');
      const head = el('div', 'group-card-head');

      const titleWrap = el('div', 'group-title-wrap');
      titleWrap.appendChild(el('strong', '', g.name || 'Unnamed Group'));
      head.appendChild(titleWrap);

      const controls = el('div', 'group-controls-top');
      if (g.online) {
        controls.appendChild(el('span', 'pill pill-ok', `${g.size} members`));
      } else {
        controls.appendChild(el('span', 'pill pill-muted', 'Saved (offline)'));
      }

      const modePill = el(
        'span',
        'pill pill-muted',
        (g.replyMode || 'dm') === 'group' ? 'Reply: Group' : 'Reply: DM',
      );
      const formatScopePill = (isAll, count) =>
        isAll ? 'All Employees' : `${count} Employee${count === 1 ? '' : 's'}`;
      const scopePill = el(
        'span',
        'pill pill-muted',
        formatScopePill(g.showAllCandidates !== false, selectedIds.length),
      );
      const headUnsaved = el('span', 'unsaved-badge hidden', 'Unsaved');
      controls.appendChild(modePill);
      controls.appendChild(scopePill);
      controls.appendChild(headUnsaved);

      const enabledLabel = el('label', 'switch-label');
      const enabledCheckbox = document.createElement('input');
      enabledCheckbox.type = 'checkbox';
      enabledCheckbox.checked = Boolean(g.enabled);
      const enabledText = el('span', '', enabledCheckbox.checked ? 'ON' : 'OFF');
      enabledLabel.appendChild(enabledCheckbox);
      enabledLabel.appendChild(enabledText);
      controls.appendChild(enabledLabel);

      const toggleBtn = el(
        'button',
        'btn btn-ghost btn-sm btn-toggle',
        isExpanded ? 'Close ▴' : 'Open ▾',
      );
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
      controls.appendChild(toggleBtn);

      head.appendChild(controls);
      card.appendChild(head);

      const body = el('div', `group-card-body ${isExpanded ? '' : 'hidden'}`);

      toggleBtn.addEventListener('click', () => {
        const opening = body.classList.contains('hidden');
        body.classList.toggle('hidden', !opening);
        toggleBtn.textContent = opening ? 'Close ▴' : 'Open ▾';
        toggleBtn.setAttribute('aria-expanded', String(opening));
        if (opening) state.expandedGroups.add(g.jid);
        else state.expandedGroups.delete(g.jid);
      });

      const formGrid = el('div', 'form-grid');

      const replyModeLabel = el('label', '', 'Where to send replies');
      const replyModeSelect = el('select', 'select');
      for (const [val, txt] of [
        ['dm', 'Send in DM to sender (Private)'],
        ['group', 'Reply inside Group'],
      ]) {
        const opt = el('option', '', txt);
        opt.value = val;
        if ((g.replyMode || 'dm') === val) opt.selected = true;
        replyModeSelect.appendChild(opt);
      }
      replyModeLabel.appendChild(replyModeSelect);
      formGrid.appendChild(replyModeLabel);

      const scopeLabel = el('label', '', 'Employee Pool');
      const scopeSelect = el('select', 'select');
      for (const [val, txt] of [
        ['all', 'All Employees (Dynamic)'],
        ['selected', 'Selected Employees Only'],
      ]) {
        const opt = el('option', '', txt);
        opt.value = val;
        if (g.showAllCandidates === false && val === 'selected') opt.selected = true;
        if (g.showAllCandidates !== false && val === 'all') opt.selected = true;
        scopeSelect.appendChild(opt);
      }
      scopeLabel.appendChild(scopeSelect);
      formGrid.appendChild(scopeLabel);

      body.appendChild(formGrid);

      const assignedBar = el('div', `assigned-summary-bar ${g.showAllCandidates === false ? '' : 'hidden'}`);
      const chipsWrap = el('div', 'chip-row');
      renderAssignedChips(chipsWrap, selectedIds);
      const manageBtn = el('button', 'btn btn-ghost btn-sm', 'Manage Employees');
      manageBtn.type = 'button';

      const unsavedBadge = el('span', 'unsaved-badge hidden', 'Unsaved changes');
      const markDirty = () => {
        unsavedBadge.classList.remove('hidden');
        headUnsaved.classList.remove('hidden');
      };

      enabledCheckbox.addEventListener('change', () => {
        enabledText.textContent = enabledCheckbox.checked ? 'ON' : 'OFF';
        markDirty();
      });

      replyModeSelect.addEventListener('change', () => {
        modePill.textContent = replyModeSelect.value === 'group' ? 'Reply: Group' : 'Reply: DM';
        markDirty();
      });

      manageBtn.addEventListener('click', () => {
        openEmployeePicker({
          groupName: g.name || g.jid,
          initialIds: selectedIds,
          onApply: (nextIds) => {
            selectedIds = nextIds;
            renderAssignedChips(chipsWrap, selectedIds);
            scopePill.textContent = formatScopePill(false, selectedIds.length);
            markDirty();
          },
        });
      });

      assignedBar.appendChild(chipsWrap);
      assignedBar.appendChild(manageBtn);
      body.appendChild(assignedBar);

      scopeSelect.addEventListener('change', () => {
        const isSelected = scopeSelect.value === 'selected';
        assignedBar.classList.toggle('hidden', !isSelected);
        scopePill.textContent = formatScopePill(!isSelected, selectedIds.length);
        markDirty();
      });

      const ccLabel = el('label', '', 'Additional Static CC Emails (comma-separated, added on every group email)');
      const ccInput = document.createElement('input');
      ccInput.type = 'text';
      ccInput.placeholder = 'hr@edgeexa.com, lead@edgeexa.com';
      ccInput.value = (g.ccEmails || []).join(', ');
      ccInput.addEventListener('input', markDirty);
      ccLabel.appendChild(ccInput);

      const spLabel = el('label', '', 'Spokesperson (Email TO — client & extra emails go in CC)');
      const spSelect = document.createElement('select');
      spSelect.className = 'select';
      const noneOpt = el('option', '', '— None (fallback: send TO client) —');
      noneOpt.value = '';
      spSelect.appendChild(noneOpt);
      for (const sp of state.spokespeople) {
        if (sp.active === false && String(sp._id) !== String(g.spokespersonId || '')) continue;
        const inactiveNote = sp.active === false ? ' [Inactive — falls back to client]' : '';
        const opt = el('option', '', `${sp.name} (${sp.email})${inactiveNote}`);
        opt.value = String(sp._id);
        if (String(sp._id) === String(g.spokespersonId || '')) opt.selected = true;
        spSelect.appendChild(opt);
      }
      spSelect.addEventListener('change', markDirty);
      spLabel.appendChild(spSelect);
      body.appendChild(spLabel);
      body.appendChild(ccLabel);

      const errBox = el('div', 'alert alert-error hidden');
      errBox.style.marginTop = '10px';
      body.appendChild(errBox);

      const actionsRow = el('div', 'actions-row');
      actionsRow.style.marginTop = '12px';
      const saveBtn = el('button', 'btn btn-primary btn-sm', 'Save Group Settings');
      saveBtn.type = 'button';
      saveBtn.addEventListener('click', async () => {
        errBox.classList.add('hidden');
        saveBtn.disabled = true;
        try {
          const ccEmails = ccInput.value
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);

          const nextPayload = {
            name: g.name || '',
            mode: 'client',
            enabled: enabledCheckbox.checked,
            replyMode: replyModeSelect.value,
            showAllCandidates: scopeSelect.value === 'all',
            assignedCandidateIds: selectedIds,
            ccEmails,
            spokespersonId: spSelect.value || null,
          };
          await api(`/api/groups/${encodeURIComponent(g.jid)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(nextPayload),
          });
          // Sync in-memory group state so opening Edit on a spokesperson never shows stale checkboxes.
          g.mode = 'client';
          g.enabled = nextPayload.enabled;
          g.replyMode = nextPayload.replyMode;
          g.showAllCandidates = nextPayload.showAllCandidates;
          g.assignedCandidateIds = [...selectedIds];
          g.ccEmails = ccEmails;
          g.spokespersonId = nextPayload.spokespersonId || '';
          unsavedBadge.classList.add('hidden');
          headUnsaved.classList.add('hidden');
          showToast(`Saved settings for ${g.name || g.jid}`);
          await refreshSpokespeople();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.classList.remove('hidden');
        } finally {
          saveBtn.disabled = false;
        }
      });

      const makeIntakeBtn = el('button', 'btn btn-ghost btn-sm', 'Use as HR / CV Intake');
      makeIntakeBtn.type = 'button';
      makeIntakeBtn.addEventListener('click', async () => {
        const msg = intakeGroup
          ? `Switch HR / CV Intake from "${intakeGroup.name}" to "${g.name}"?\n\nOnly 1 HR / CV Intake group is allowed. "${intakeGroup.name}" will move back to Client Groups (disabled).`
          : `Set "${g.name}" as the single HR / CV Intake group?\n\nIt will move into the dedicated HR panel above with no spokesperson and no leads.`;
        if (!window.confirm(msg)) return;
        makeIntakeBtn.disabled = true;
        errBox.classList.add('hidden');
        try {
          await api(`/api/groups/${encodeURIComponent(g.jid)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: g.name || '',
              mode: 'intake',
              enabled: true,
              replaceExistingIntake: true,
              intakeAllowedPhones: g.intakeAllowedPhones || [],
              intakeAllowFromMe: g.intakeAllowFromMe !== false,
            }),
          });
          showToast(`"${g.name}" is now your HR / CV Intake group`);
          await refreshGroups();
        } catch (err) {
          errBox.textContent = err.message;
          errBox.classList.remove('hidden');
        } finally {
          makeIntakeBtn.disabled = false;
        }
      });

      actionsRow.appendChild(saveBtn);
      actionsRow.appendChild(makeIntakeBtn);
      actionsRow.appendChild(unsavedBadge);
      body.appendChild(actionsRow);

      card.appendChild(body);
      listEl.appendChild(card);
    }
  }

  function renderHrIntakePanel(intakeGroup) {
    const container = $('hr-intake-container');
    const statusPill = $('hr-intake-status-pill');
    const toggleBtn = $('btn-hr-intake-toggle');
    if (!container) return;
    container._lazyLoadMembers = null;
    container.textContent = '';

    if (statusPill) {
      if (intakeGroup) {
        setPill(statusPill, `Active: ${intakeGroup.name || 'HR Group'}`, 'pill-ok');
      } else {
        setPill(statusPill, 'Not Set', 'pill-muted');
      }
    }
    if (toggleBtn) {
      toggleBtn.textContent = state.hrIntakeExpanded ? 'Close ▴' : 'Open ▾';
      toggleBtn.setAttribute('aria-expanded', String(state.hrIntakeExpanded));
    }
    container.classList.toggle('hidden', !state.hrIntakeExpanded);

    if (!intakeGroup) {
      const p = el(
        'p',
        'muted',
        'No HR / CV Intake group selected yet. Open any group under Client Groups below and click "Use as HR / CV Intake" (only 1 group allowed).',
      );
      p.style.margin = '0';
      container.appendChild(p);
      return;
    }

    const head = el('div', 'group-card-head');
    const titleWrap = el('div', 'group-title-wrap');
    titleWrap.appendChild(el('strong', '', intakeGroup.name || intakeGroup.jid));
    titleWrap.appendChild(
      el(
        'span',
        'muted',
        `${intakeGroup.size || 0} total members • Command: @bot → 1) Upload CV (PDF/DOCX)  2) View Snapshot`,
      ),
    );
    head.appendChild(titleWrap);

    const headActions = el('div', 'actions-row');
    headActions.appendChild(el('span', 'pill pill-ok', 'Active HR Group'));
    const removeBtn = el('button', 'btn btn-danger btn-sm', 'Switch to Client Group');
    removeBtn.type = 'button';
    removeBtn.addEventListener('click', async () => {
      if (
        !window.confirm(
          `Remove "${intakeGroup.name}" as HR / CV Intake group and move it back to Client Groups (disabled)?`,
        )
      ) {
        return;
      }
      removeBtn.disabled = true;
      try {
        await api(`/api/groups/${encodeURIComponent(intakeGroup.jid)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: intakeGroup.name || '',
            mode: 'client',
            enabled: false,
            intakeAllowedPhones: intakeGroup.intakeAllowedPhones || [],
            intakeAllowFromMe: intakeGroup.intakeAllowFromMe !== false,
          }),
        });
        showToast(`Moved "${intakeGroup.name}" back to Client Groups`);
        await refreshGroups();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        removeBtn.disabled = false;
      }
    });
    headActions.appendChild(removeBtn);
    head.appendChild(headActions);
    container.appendChild(head);

    // Toggle for the bot's own number
    const allowMeRow = el('div', 'hr-member-row');
    allowMeRow.style.marginTop = '12px';
    const allowMeInfo = el('div', '');
    allowMeInfo.appendChild(el('strong', '', 'Bot Number (You)'));
    allowMeInfo.appendChild(
      el('div', 'muted', 'Allow uploading CVs directly from this bot-linked WhatsApp account'),
    );
    const allowMeLabel = el('label', 'switch-label');
    const allowMeCb = document.createElement('input');
    allowMeCb.type = 'checkbox';
    allowMeCb.checked = intakeGroup.intakeAllowFromMe !== false;
    const allowMeTxt = el('span', '', allowMeCb.checked ? 'ON' : 'OFF');
    allowMeCb.addEventListener('change', () => {
      allowMeTxt.textContent = allowMeCb.checked ? 'ON' : 'OFF';
    });
    allowMeLabel.appendChild(allowMeCb);
    allowMeLabel.appendChild(allowMeTxt);
    allowMeRow.appendChild(allowMeInfo);
    allowMeRow.appendChild(allowMeLabel);
    container.appendChild(allowMeRow);

    const membersHead = el('div', 'actions-row');
    membersHead.style.justifyContent = 'space-between';
    membersHead.style.marginTop = '14px';
    membersHead.appendChild(
      el('strong', '', 'Who Can Upload CVs (Other Group Members)'),
    );
    const refreshMembersBtn = el('button', 'btn btn-ghost btn-sm', 'Refresh Members');
    refreshMembersBtn.type = 'button';
    membersHead.appendChild(refreshMembersBtn);
    container.appendChild(membersHead);

    const membersWrap = el('div', 'hr-members-list');
    membersWrap.appendChild(el('p', 'muted', 'Loading group members…'));
    container.appendChild(membersWrap);

    const errBox = el('div', 'alert alert-error hidden');
    errBox.style.marginTop = '10px';
    container.appendChild(errBox);

    let allowedSet = new Set(
      (intakeGroup.intakeAllowedPhones || [])
        .map((p) => String(p).replace(/\D/g, ''))
        .filter(Boolean),
    );

    let membersLoaded = false;
    const loadMembers = async () => {
      membersLoaded = true;
      errBox.classList.add('hidden');
      refreshMembersBtn.disabled = true;
      membersWrap.textContent = '';
      membersWrap.appendChild(el('p', 'muted', 'Loading group members…'));
      try {
        const res = await api(`/api/groups/${encodeURIComponent(intakeGroup.jid)}/members`);
        const members = res.members || [];
        membersWrap.textContent = '';
        if (members.length === 0) {
          membersWrap.appendChild(
            el(
              'p',
              'muted',
              'No other members found in this group (only the bot number is currently present).',
            ),
          );
          return;
        }
        for (const m of members) {
          const row = el('div', 'hr-member-row');
          const info = el('div', 'actions-row');
          info.appendChild(el('strong', '', m.phoneDisplay || `+${m.phoneDigits}`));
          if (m.isAdmin) {
            info.appendChild(el('span', 'pill pill-muted', 'Group Admin'));
          }
          const lbl = el('label', 'switch-label');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = allowedSet.has(m.phoneDigits);
          const txt = el('span', '', cb.checked ? 'ON' : 'OFF');
          cb.addEventListener('change', () => {
            if (cb.checked) allowedSet.add(m.phoneDigits);
            else allowedSet.delete(m.phoneDigits);
            txt.textContent = cb.checked ? 'ON' : 'OFF';
          });
          lbl.appendChild(cb);
          lbl.appendChild(txt);
          row.appendChild(info);
          row.appendChild(lbl);
          membersWrap.appendChild(row);
        }
      } catch (err) {
        membersWrap.textContent = '';
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      } finally {
        refreshMembersBtn.disabled = false;
      }
    };

    refreshMembersBtn.addEventListener('click', loadMembers);

    const actions = el('div', 'actions-row');
    actions.style.marginTop = '12px';
    const saveHrBtn = el('button', 'btn btn-primary btn-sm', 'Save HR Upload Permissions');
    saveHrBtn.type = 'button';
    saveHrBtn.addEventListener('click', async () => {
      errBox.classList.add('hidden');
      saveHrBtn.disabled = true;
      try {
        await api(`/api/groups/${encodeURIComponent(intakeGroup.jid)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: intakeGroup.name || '',
            mode: 'intake',
            enabled: true,
            intakeAllowedPhones: [...allowedSet],
            intakeAllowFromMe: allowMeCb.checked,
          }),
        });
        intakeGroup.intakeAllowedPhones = [...allowedSet];
        intakeGroup.intakeAllowFromMe = allowMeCb.checked;
        showToast('HR / CV Intake upload permissions saved');
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      } finally {
        saveHrBtn.disabled = false;
      }
    });
    actions.appendChild(saveHrBtn);
    container.appendChild(actions);

    if (state.hrIntakeExpanded) {
      loadMembers();
    } else {
      container._lazyLoadMembers = () => {
        if (!membersLoaded) loadMembers();
      };
    }
  }

  async function refreshClients() {
    const tbody = $('clients-tbody');
    const emptyMsg = $('clients-empty');
    const q = $('client-search').value.trim();
    const qs = q ? `?q=${encodeURIComponent(q)}` : '';

    let data;
    try {
      data = await api(`/api/clients${qs}`);
    } catch (err) {
      tbody.textContent = '';
      emptyMsg.textContent = err.message;
      emptyMsg.classList.remove('hidden');
      return;
    }

    const clients = data.clients || [];
    tbody.textContent = '';
    if (clients.length === 0) {
      emptyMsg.textContent = 'No saved clients yet.';
      emptyMsg.classList.remove('hidden');
      return;
    }
    emptyMsg.classList.add('hidden');

    for (const c of clients) {
      const tr = document.createElement('tr');
      tr.appendChild(el('td', '', c.phone || c.phoneDigits || '—'));
      tr.appendChild(el('td', '', c.name || '—'));
      tr.appendChild(el('td', '', c.email || '—'));

      const srcTd = document.createElement('td');
      srcTd.appendChild(
        el('span', `pill ${c.source === 'whatsapp' ? 'pill-ok' : 'pill-muted'}`, c.source || 'admin'),
      );
      tr.appendChild(srcTd);

      const actTd = document.createElement('td');
      const wrap = el('div', 'actions-row');
      const editBtn = el('button', 'btn btn-ghost btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => {
        $('client-form-error').classList.add('hidden');
        $('client-form-title').textContent = `Edit ${c.phone}`;
        $('client-db-id').value = c._id;
        $('client-phone').value = c.phone || '';
        $('client-email').value = c.email || '';
        $('client-name').value = c.name || '';
        $('client-import-card').classList.add('hidden');
        $('client-form-card').classList.remove('hidden');
      });

      const delBtn = el('button', 'btn btn-danger btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Delete saved client ${c.phone} (${c.email})?`)) return;
        try {
          await api(`/api/clients/${encodeURIComponent(c._id)}`, { method: 'DELETE' });
          showToast(`Deleted ${c.phone}`);
          await refreshClients();
        } catch (err) {
          showToast(err.message, true);
        }
      });

      wrap.appendChild(editBtn);
      wrap.appendChild(delBtn);
      actTd.appendChild(wrap);
      tr.appendChild(actTd);

      tbody.appendChild(tr);
    }
  }

  async function refreshLeads() {
    const tbody = $('leads-tbody');
    const emptyMsg = $('leads-empty');
    const typeFilter = $('lead-filter-type').value;
    const qs = typeFilter ? `?type=${encodeURIComponent(typeFilter)}` : '';

    let data;
    try {
      data = await api(`/api/leads${qs}`);
    } catch (err) {
      tbody.textContent = '';
      emptyMsg.textContent = err.message;
      emptyMsg.classList.remove('hidden');
      return;
    }

    const leads = data.leads || [];
    tbody.textContent = '';
    if (leads.length === 0) {
      emptyMsg.textContent = 'No leads captured yet.';
      emptyMsg.classList.remove('hidden');
      return;
    }
    emptyMsg.classList.add('hidden');

    for (const lead of leads) {
      const tr = document.createElement('tr');
      const timeText = lead.createdAt ? new Date(lead.createdAt).toLocaleString() : '—';
      tr.appendChild(el('td', 'muted', timeText));

      const typeTd = document.createElement('td');
      typeTd.appendChild(el('span', 'pill pill-muted', lead.type));
      tr.appendChild(typeTd);

      const userTd = document.createElement('td');
      userTd.appendChild(el('div', '', lead.phone || '—'));
      if (lead.pushName) {
        userTd.appendChild(el('div', 'muted', lead.pushName));
      }
      tr.appendChild(userTd);

      const detailParts = [];
      if (lead.groupName) detailParts.push(`Group: ${lead.groupName}`);
      if (lead.toEmails?.length) detailParts.push(`TO: ${lead.toEmails.join(', ')}`);
      if (lead.email) detailParts.push(`Client Email: ${lead.email} (${lead.emailStatus || '—'})`);
      if (lead.spokespersonEmail && (!lead.toEmails?.length || !lead.toEmails.includes(lead.spokespersonEmail))) {
        detailParts.push(`Spokesperson: ${lead.spokespersonEmail}`);
      }
      if (lead.preferredInterviewSlot) detailParts.push(`Slot: ${lead.preferredInterviewSlot}`);
      if (typeof lead.wantsCalendarInvite === 'boolean') {
        detailParts.push(`Calendar Invite: ${lead.wantsCalendarInvite ? 'Yes' : 'No'}`);
      }
      if (lead.ccEmails?.length) detailParts.push(`CC: ${lead.ccEmails.join(', ')}`);
      if (lead.queryText) detailParts.push(`Query: ${lead.queryText}`);
      if (lead.notes) detailParts.push(`Notes: ${lead.notes}`);
      if (lead.requirement?.platform) {
        detailParts.push(`Platform: ${lead.requirement.platform}`);
      }
      if (lead.requirement?.modules?.length) {
        detailParts.push(`Modules: ${lead.requirement.modules.join(', ')}`);
      }
      if (lead.requirement?.experienceMin !== null && lead.requirement?.experienceMin !== undefined) {
        const expText =
          lead.requirement.experienceMax !== null && lead.requirement.experienceMax !== undefined
            ? `${lead.requirement.experienceMin}-${lead.requirement.experienceMax} yrs`
            : `${lead.requirement.experienceMin}+ yrs`;
        detailParts.push(`Exp: ${expText}`);
      }
      if (lead.requirement?.role) detailParts.push(`Role: ${lead.requirement.role}`);
      tr.appendChild(el('td', '', detailParts.join(' | ') || '—'));

      tr.appendChild(el('td', '', (lead.candidateIds || []).join(', ') || '—'));

      const statusTd = document.createElement('td');
      const select = el('select', 'select');
      for (const st of ['NEW', 'CONTACTED', 'CLOSED']) {
        const opt = el('option', '', st);
        opt.value = st;
        if (lead.status === st) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', async () => {
        try {
          await api(`/api/leads/${encodeURIComponent(lead._id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: select.value }),
          });
          showToast('Lead status updated');
        } catch (err) {
          showToast(err.message, true);
          await refreshLeads();
        }
      });
      statusTd.appendChild(select);
      tr.appendChild(statusTd);

      tbody.appendChild(tr);
    }
  }

  function populateSpokespersonSelect(selectEl, spokespeople, selectedId, emptyLabel) {
    selectEl.textContent = '';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = emptyLabel;
    selectEl.appendChild(noneOpt);
    for (const sp of spokespeople || []) {
      const opt = document.createElement('option');
      opt.value = String(sp._id);
      opt.textContent = `${sp.name} (${sp.email})${sp.active === false ? ' [Inactive]' : ''}`;
      if (selectedId && String(sp._id) === String(selectedId)) opt.selected = true;
      selectEl.appendChild(opt);
    }
  }

  function updateDmScopePickerUi() {
    const showAll = $('dm-access-all-profiles').checked;
    $('dm-access-picker-row').classList.toggle('hidden', showAll);
    $('dm-access-picked-summary').textContent = `${state.dmAssignedIds.length} profile${state.dmAssignedIds.length === 1 ? '' : 's'} selected`;
  }

  function openDmAccessForm(entry = null) {
    $('dm-access-form-error').classList.add('hidden');
    $('dm-access-form').reset();
    $('dm-access-id').value = entry?._id || '';
    $('dm-access-phone').value = entry?.phone || '';
    $('dm-access-phone').disabled = Boolean(entry?._id);
    $('dm-access-name').value = entry?.name || '';
    $('dm-access-email').value = entry?.email || '';
    $('dm-access-status').value = entry?.status || 'APPROVED';
    $('dm-access-all-profiles').checked = entry ? entry.showAllCandidates !== false : true;
    state.dmAssignedIds = Array.isArray(entry?.assignedCandidateIds) ? [...entry.assignedCandidateIds] : [];
    populateSpokespersonSelect(
      $('dm-access-spokesperson'),
      state.spokespeople,
      entry?.spokespersonId || '',
      'Use DM default',
    );
    updateDmScopePickerUi();
    $('dm-access-form').classList.remove('hidden');
  }

  async function refreshDmSettings() {
    const tbody = $('dm-access-tbody');
    const emptyMsg = $('dm-access-empty');
    const statusFilter = $('dm-access-filter').value;
    const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';

    let data;
    try {
      data = await api(`/api/dm-settings${qs}`);
    } catch (err) {
      tbody.textContent = '';
      emptyMsg.textContent = err.message;
      emptyMsg.classList.remove('hidden');
      return;
    }

    state.dmSettings = data.settings || { dmSpokespersonId: '', dmNotifyEmail: '' };
    state.spokespeople = data.spokespeople || state.spokespeople || [];
    state.dmAccessList = data.accessList || [];
    const todayKey = data.todayKey || '';
    const maxChecks = Number(data.maxStatusChecksPerWindow) || 3;
    const windowMs = Number(data.statusCheckWindowMs) || 5 * 60 * 1000;

    $('dm-notify-email').value = state.dmSettings.dmNotifyEmail || '';
    populateSpokespersonSelect(
      $('dm-spokesperson-select'),
      state.spokespeople,
      state.dmSettings.dmSpokespersonId || '',
      'None (use contact email / representative)',
    );

    tbody.textContent = '';
    if (state.dmAccessList.length === 0) {
      emptyMsg.textContent = 'No DM access requests or allowed numbers yet.';
      emptyMsg.classList.remove('hidden');
      return;
    }
    emptyMsg.classList.add('hidden');

    for (const entry of state.dmAccessList) {
      const tr = document.createElement('tr');
      const whoTd = document.createElement('td');
      whoTd.appendChild(el('div', '', entry.phone || '—'));
      if (entry.name) whoTd.appendChild(el('div', 'muted', entry.name));
      if (entry.email) whoTd.appendChild(el('div', 'muted', entry.email));
      tr.appendChild(whoTd);

      const statusTd = document.createElement('td');
      const pillClass =
        entry.status === 'APPROVED'
          ? 'pill-ok'
          : entry.status === 'BLOCKED'
            ? 'pill-err'
            : 'pill-warn';
      statusTd.appendChild(el('span', `pill ${pillClass}`, entry.status));
      if (entry.status === 'APPROVED' && entry.approvalSource === 'GROUP_AUTO') {
        const groupLabel =
          Array.isArray(entry.sourceGroupNames) && entry.sourceGroupNames.length > 0
            ? entry.sourceGroupNames.join(', ')
            : 'WhatsApp Group';
        statusTd.appendChild(
          el('div', 'muted', `Auto approved via WhatsApp group: ${groupLabel}`),
        );
      } else if (entry.status === 'APPROVED' && entry.approvalSource === 'OPEN_DM') {
        statusTd.appendChild(el('div', 'muted', 'Legacy Open DM'));
      }
      if (
        (entry.status === 'PENDING' || entry.status === 'BLOCKED') &&
        todayKey &&
        entry.statusCheckDate === todayKey
      ) {
        const used = Number(entry.statusCheckCount) || 0;
        if (used > maxChecks) {
          statusTd.appendChild(el('div', 'muted', 'Paused today (5-min limit reached)'));
        } else {
          const cutoff = Date.now() - windowMs;
          const recentCount = (Array.isArray(entry.statusCheckTimestamps) ? entry.statusCheckTimestamps : [])
            .map((t) => new Date(t).getTime())
            .filter((ms) => Number.isFinite(ms) && ms >= cutoff).length;
          if (recentCount > 0) {
            statusTd.appendChild(el('div', 'muted', `Recent checks: ${recentCount}/${maxChecks} (5 min)`));
          }
        }
      }
      tr.appendChild(statusTd);

      tr.appendChild(el('td', 'muted', entry.lastQuery || '—'));

      const scopeText =
        entry.approvalSource === 'GROUP_AUTO'
          ? `Group scope: ${
              Array.isArray(entry.sourceGroupNames) && entry.sourceGroupNames.length > 0
                ? entry.sourceGroupNames.join(', ')
                : 'WhatsApp Group'
            }`
          : entry.showAllCandidates === false
            ? `Selected (${(entry.assignedCandidateIds || []).length})${entry.spokespersonName ? ` • ${entry.spokespersonName}` : ''}`
            : `All Profiles${entry.spokespersonName ? ` • ${entry.spokespersonName}` : ''}`;
      tr.appendChild(el('td', '', scopeText));

      const actTd = document.createElement('td');
      const wrap = el('div', 'actions-row');
      if (entry.status !== 'APPROVED') {
        const approveBtn = el('button', 'btn btn-primary btn-sm', 'Approve');
        approveBtn.type = 'button';
        approveBtn.addEventListener('click', async () => {
          try {
            const result = await api(`/api/dm-settings/access/${encodeURIComponent(entry._id)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: 'APPROVED' }),
            });
            if (result?.notification?.sent) {
              showToast(`Approved DM access for ${entry.phone} — WhatsApp notification sent`);
            } else if (result?.notification) {
              showToast(
                `Approved ${entry.phone}, but WhatsApp notification failed: ${result.notification.reason || 'Unavailable'}`,
                true,
              );
            } else {
              showToast(`Approved DM access for ${entry.phone}`);
            }
            await refreshDmSettings();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        wrap.appendChild(approveBtn);
      }
      if (entry.status !== 'BLOCKED') {
        const blockBtn = el('button', 'btn btn-danger btn-sm', 'Block');
        blockBtn.type = 'button';
        blockBtn.addEventListener('click', async () => {
          try {
            await api(`/api/dm-settings/access/${encodeURIComponent(entry._id)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: 'BLOCKED' }),
            });
            showToast(`Blocked DM access for ${entry.phone}`);
            await refreshDmSettings();
          } catch (err) {
            showToast(err.message, true);
          }
        });
        wrap.appendChild(blockBtn);
      }
      const editBtn = el('button', 'btn btn-ghost btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openDmAccessForm(entry));
      wrap.appendChild(editBtn);

      const delBtn = el('button', 'btn btn-ghost btn-sm', 'Delete');
      delBtn.type = 'button';
      delBtn.addEventListener('click', async () => {
        if (!window.confirm(`Remove ${entry.phone} from DM access list?`)) return;
        try {
          await api(`/api/dm-settings/access/${encodeURIComponent(entry._id)}`, { method: 'DELETE' });
          showToast('Removed DM access entry');
          await refreshDmSettings();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      wrap.appendChild(delBtn);

      actTd.appendChild(wrap);
      tr.appendChild(actTd);
      tbody.appendChild(tr);
    }
  }

  function wireEvents() {
    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('login-error').classList.add('hidden');
      try {
        await api('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: $('login-username').value.trim(),
            password: $('login-password').value,
          }),
        });
        $('login-password').value = '';
        showApp();
      } catch (err) {
        $('login-error').textContent = err.message;
        $('login-error').classList.remove('hidden');
      }
    });

    $('btn-admin-logout').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      showLogin();
    });

    for (const tabBtn of document.querySelectorAll('.tab')) {
      tabBtn.addEventListener('click', () => {
        const target = tabBtn.dataset.tab;
        for (const b of document.querySelectorAll('.tab')) b.classList.remove('active');
        tabBtn.classList.add('active');
        for (const panel of document.querySelectorAll('.tab-panel')) {
          panel.classList.toggle('hidden', panel.id !== `tab-${target}`);
        }
        if (target === 'candidates') refreshCandidates().catch(() => {});
        if (target === 'dm-settings') refreshDmSettings().catch(() => {});
        if (target === 'groups') refreshGroups({ force: false }).catch(() => {});
        if (target === 'clients') refreshClients().catch(() => {});
        if (target === 'leads') refreshLeads().catch(() => {});
      });
    }

    $('btn-wa-connect').addEventListener('click', async () => {
      try {
        await api('/api/whatsapp/connect', { method: 'POST' });
        showToast('Starting WhatsApp connection…');
        await refreshWhatsAppStatus();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-wa-logout').addEventListener('click', async () => {
      if (!window.confirm('Log out the linked WhatsApp device? You will need to scan a new QR code.')) return;
      try {
        await api('/api/whatsapp/logout', { method: 'POST' });
        showToast('WhatsApp session logged out');
        await refreshWhatsAppStatus();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('btn-new-candidate').addEventListener('click', () => openCandidateForm(null));
    $('btn-close-form').addEventListener('click', closeCandidateForm);
    $('btn-cancel-candidate').addEventListener('click', closeCandidateForm);

    $('btn-edit-rep').addEventListener('click', () => {
      const rep = state.currentRep || {};
      $('rep-form-error').classList.add('hidden');
      $('rep-name').value = rep.name || '';
      $('rep-role').value = rep.role || '';
      $('rep-phone').value = rep.phone || '';
      $('rep-email').value = rep.email || '';
      $('rep-hours').value = rep.hours || '';
      $('rep-details').classList.add('hidden');
      $('btn-edit-rep').classList.add('hidden');
      $('rep-form').classList.remove('hidden');
    });

    $('btn-cancel-rep').addEventListener('click', () => {
      $('rep-form').classList.add('hidden');
      $('rep-details').classList.remove('hidden');
      $('btn-edit-rep').classList.remove('hidden');
    });

    $('rep-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('rep-form-error').classList.add('hidden');
      const saveBtn = $('btn-save-rep');
      saveBtn.disabled = true;
      try {
        await api('/api/whatsapp/rep', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: $('rep-name').value.trim(),
            role: $('rep-role').value.trim(),
            phone: $('rep-phone').value.trim(),
            email: $('rep-email').value.trim(),
            hours: $('rep-hours').value.trim(),
          }),
        });
        showToast('Representative contact updated');
        $('rep-form').classList.add('hidden');
        $('rep-details').classList.remove('hidden');
        $('btn-edit-rep').classList.remove('hidden');
        await refreshWhatsAppStatus();
      } catch (err) {
        $('rep-form-error').textContent = err.message;
        $('rep-form-error').classList.remove('hidden');
      } finally {
        saveBtn.disabled = false;
      }
    });

    $('btn-dismiss-import-banner').addEventListener('click', () => {
      $('candidates-import-banner').classList.add('hidden');
    });
    $('btn-bulk-toggle-saved').addEventListener('click', () => {
      state.bulkCv.showSaved = !state.bulkCv.showSaved;
      renderBulkCvTable();
    });
    $('btn-bulk-cv').addEventListener('click', openBulkCvModal);
    $('btn-bulk-close').addEventListener('click', () => closeBulkCvModal());
    $('btn-bulk-cancel').addEventListener('click', () => closeBulkCvModal());
    $('bulk-cv-modal').addEventListener('click', (e) => {
      if (e.target === $('bulk-cv-modal')) closeBulkCvModal();
    });
    $('bulk-cv-input').addEventListener('change', (e) => {
      addFilesToBulkQueue(e.target.files);
      e.target.value = '';
    });
    $('btn-bulk-clear').addEventListener('click', () => {
      if (state.bulkCv.parsing || state.bulkCv.saving) return;
      state.bulkCv.rows = [];
      state.bulkCv.savedHistory = [];
      state.bulkCv.showSaved = false;
      renderBulkCvTable();
    });
    $('bulk-select-all').addEventListener('change', (e) => {
      const checked = e.target.checked;
      for (const r of state.bulkCv.rows) {
        if (r.status === 'ready' || r.status === 'duplicate') {
          r.checked = checked;
        }
      }
      renderBulkCvTable();
    });
    $('btn-bulk-create').addEventListener('click', saveSelectedBulkRows);

    const dropZone = $('bulk-drop-zone');
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      addFilesToBulkQueue(e.dataTransfer?.files);
    });

    $('btn-parse-single-cv').addEventListener('click', parseSingleCvFile);
    $('single-cv-file').addEventListener('change', () => {
      if ($('single-cv-file').files?.[0]) {
        parseSingleCvFile();
      }
    });
    $('btn-preview-form-snapshot').addEventListener('click', () => {
      previewSnapshotFromPayload(
        { ...readCandidateFormPayload(), view: 'internal' },
        'Internal Snapshot Preview (Full)',
      );
    });
    $('btn-preview-form-masked').addEventListener('click', () => {
      previewSnapshotFromPayload(
        { ...readCandidateFormPayload(), salaryRange: $('cand-salary-range').value.trim(), view: 'market' },
        'Market Snapshot Preview (Masked)',
      );
    });
    $('btn-cv-view-all').addEventListener('click', () => {
      state.cvViewMode = 'all';
      refreshCandidates().catch(() => {});
    });
    $('btn-cv-view-internal').addEventListener('click', () => {
      state.cvViewMode = 'internal';
      refreshCandidates().catch(() => {});
    });
    $('btn-cv-view-market').addEventListener('click', () => {
      state.cvViewMode = 'market';
      refreshCandidates().catch(() => {});
    });
    $('btn-toggle-mask-policy').addEventListener('click', () => {
      syncMaskPolicyForm(state.marketMaskPolicy);
      $('mask-policy-error').classList.add('hidden');
      $('market-mask-card').classList.toggle('hidden');
    });
    $('btn-close-mask-policy').addEventListener('click', () => {
      $('market-mask-card').classList.add('hidden');
    });
    $('market-mask-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('mask-policy-error').classList.add('hidden');
      const btn = $('btn-save-mask-policy');
      btn.disabled = true;
      try {
        const res = await api('/api/candidates/mask-policy', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            nameMode: $('mask-name-mode').value,
            hideContactInfo: $('mask-hide-contact').checked,
            hideLocation: $('mask-hide-location').checked,
            hideWorkShift: $('mask-hide-shift').checked,
            hideClientLocation: $('mask-hide-client-loc').checked,
            hideSalaryRange: $('mask-hide-salary').checked,
            hideOriginalFilename: $('mask-hide-filename').checked,
          }),
        });
        state.marketMaskPolicy = res.marketMaskPolicy || state.marketMaskPolicy;
        showToast('Market CV masking rules saved');
        await refreshCandidates();
      } catch (err) {
        $('mask-policy-error').textContent = err.message;
        $('mask-policy-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-snap-close').addEventListener('click', closeSnapshotPreviewModal);
    $('btn-snap-ok').addEventListener('click', closeSnapshotPreviewModal);
    $('snapshot-preview-modal').addEventListener('click', (e) => {
      if (e.target === $('snapshot-preview-modal')) closeSnapshotPreviewModal();
    });

    $('cand-image').addEventListener('change', (e) => {
      revokePreviewUrl();
      const file = e.target.files?.[0];
      if (!file) return;
      state.previewObjectUrl = URL.createObjectURL(file);
      $('cand-preview-img').src = state.previewObjectUrl;
      $('cand-preview-note').textContent = `Selected: ${file.name} (${Math.round(file.size / 1024)} KB)`;
      $('cand-preview-wrap').classList.remove('hidden');
    });

    $('candidate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('cand-form-error').classList.add('hidden');
      const saveBtn = $('btn-save-candidate');
      saveBtn.disabled = true;

      try {
        const dbId = $('cand-db-id').value.trim();
        const formData = new FormData();
        formData.append('candidateId', $('cand-id').value.trim() || 'AUTO');
        formData.append('name', $('cand-name').value.trim());
        formData.append('platform', $('cand-platform').value.trim() || 'ServiceNow');
        formData.append('title', $('cand-title').value.trim());
        formData.append('roleLabel', $('cand-role-label').value.trim());
        formData.append('modules', $('cand-modules').value.trim());
        formData.append('experienceYearsMin', $('cand-exp-min').value.trim());
        formData.append('serviceNowExperience', $('cand-exp-label').value.trim());
        formData.append('itExperience', $('cand-exp-label').value.trim());
        formData.append('availability', $('cand-availability').value.trim());
        formData.append('location', $('cand-location').value.trim());
        formData.append('workShift', $('cand-shift').value.trim());
        formData.append('salaryRange', $('cand-salary-range').value.trim());
        formData.append('contactPhone', $('cand-contact-phone').value.trim());
        formData.append('contactEmail', $('cand-contact-email').value.trim());
        formData.append('linkedinUrl', $('cand-linkedin-url').value.trim());
        formData.append('certifications', $('cand-certs').value.trim());
        formData.append('roleTags', $('cand-role-tags').value.trim());
        formData.append('summary', $('cand-summary').value.trim());
        formData.append('active', String($('cand-active').checked));
        if ($('cand-cv-hash').value.trim()) {
          formData.append('cvFileHash', $('cand-cv-hash').value.trim());
        }
        if ($('cand-key-project').value.trim()) {
          formData.append('keyProject', $('cand-key-project').value.trim());
        }
        if ($('cand-business-outcomes').value.trim()) {
          formData.append('businessOutcomes', $('cand-business-outcomes').value.trim());
        }
        if ($('cand-review-status').value.trim() || $('cand-active').checked) {
          formData.append('reviewStatus', $('cand-active').checked ? 'APPROVED' : 'PENDING_REVIEW');
        }

        const imageFile = $('cand-image').files?.[0];
        if (imageFile) {
          formData.append('image', imageFile);
        } else {
          formData.append('cvImageUrl', $('cand-image-url').value.trim());
        }

        const pdfFile = $('cand-pdf').files?.[0] || state.parsedSingleCvFile;
        if (pdfFile) {
          formData.append('cvPdf', pdfFile);
        } else {
          formData.append('cvPdfUrl', $('cand-pdf-url').value.trim());
        }

        const maskedPdfFile = $('cand-masked-pdf').files?.[0];
        if (maskedPdfFile) {
          formData.append('maskedCvPdf', maskedPdfFile);
        } else {
          formData.append('maskedCvPdfUrl', $('cand-masked-pdf-url').value.trim());
        }

        const url = dbId ? `/api/candidates/${encodeURIComponent(dbId)}` : '/api/candidates';
        const method = dbId ? 'PUT' : 'POST';
        await api(url, { method, body: formData });

        showToast(dbId ? 'Employee updated' : 'Employee added');
        closeCandidateForm();
        await refreshCandidates();
      } catch (err) {
        $('cand-form-error').textContent = err.message;
        $('cand-form-error').classList.remove('hidden');
      } finally {
        saveBtn.disabled = false;
      }
    });

    $('btn-new-spokesperson').addEventListener('click', () => openSpokespersonForm(null));
    $('btn-cancel-spokesperson').addEventListener('click', closeSpokespersonForm);
    $('spokesperson-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('sp-form-error').classList.add('hidden');
      const btn = $('btn-save-spokesperson');
      btn.disabled = true;
      try {
        const dbId = $('sp-db-id').value.trim();
        const payload = {
          name: $('sp-name').value.trim(),
          email: $('sp-email').value.trim(),
          phone: $('sp-phone').value.trim(),
          active: $('sp-active').checked,
        };
        if (state.groups.length > 0) {
          payload.groupJids = Array.from(
            $('sp-groups-picker').querySelectorAll('input[type="checkbox"]:checked'),
          ).map((cb) => cb.value);
        }
        const url = dbId ? `/api/spokespeople/${encodeURIComponent(dbId)}` : '/api/spokespeople';
        const method = dbId ? 'PUT' : 'POST';
        await api(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        showToast(dbId ? 'Spokesperson updated' : 'Spokesperson added');
        closeSpokespersonForm();
        await refreshGroups();
      } catch (err) {
        $('sp-form-error').textContent = err.message;
        $('sp-form-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-hr-intake-toggle').addEventListener('click', () => {
      const container = $('hr-intake-container');
      const toggleBtn = $('btn-hr-intake-toggle');
      state.hrIntakeExpanded = !state.hrIntakeExpanded;
      container.classList.toggle('hidden', !state.hrIntakeExpanded);
      toggleBtn.textContent = state.hrIntakeExpanded ? 'Close ▴' : 'Open ▾';
      toggleBtn.setAttribute('aria-expanded', String(state.hrIntakeExpanded));
      if (state.hrIntakeExpanded && typeof container._lazyLoadMembers === 'function') {
        container._lazyLoadMembers();
      }
    });
    $('btn-refresh-groups').addEventListener('click', () => refreshGroups({ force: true }).catch(() => {}));
    $('common-group-menu-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('common-group-menu-error').classList.add('hidden');
      const btn = $('btn-save-common-menu');
      btn.disabled = true;
      try {
        await api('/api/groups/menu', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            groupMenuMessage: $('common-group-menu-input').value.trim(),
          }),
        });
        showToast('Common group menu saved for all groups');
      } catch (err) {
        $('common-group-menu-error').textContent = err.message;
        $('common-group-menu-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    $('btn-picker-close').addEventListener('click', closeEmployeePicker);
    $('btn-picker-cancel').addEventListener('click', closeEmployeePicker);
    $('emp-picker-modal').addEventListener('click', (e) => {
      if (e.target === $('emp-picker-modal')) closeEmployeePicker();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('snapshot-preview-modal').classList.contains('hidden')) {
        closeSnapshotPreviewModal();
      } else if (!$('bulk-cv-modal').classList.contains('hidden')) {
        closeBulkCvModal();
      } else if (!$('emp-picker-modal').classList.contains('hidden')) {
        closeEmployeePicker();
      }
    });
    $('emp-picker-search').addEventListener('input', renderPickerList);
    $('emp-picker-platform').addEventListener('change', renderPickerList);
    $('emp-picker-exp').addEventListener('change', renderPickerList);
    $('btn-picker-select-visible').addEventListener('click', () => {
      for (const c of getFilteredPickerCandidates()) {
        state.picker.selected.add(String(c.candidateId).toUpperCase());
      }
      renderPickerList();
    });
    $('btn-picker-clear-visible').addEventListener('click', () => {
      for (const c of getFilteredPickerCandidates()) {
        state.picker.selected.delete(String(c.candidateId).toUpperCase());
      }
      renderPickerList();
    });
    $('btn-picker-clear-all').addEventListener('click', () => {
      state.picker.selected.clear();
      renderPickerList();
    });
    $('btn-picker-apply').addEventListener('click', () => {
      if (typeof state.picker.onApply === 'function') {
        state.picker.onApply([...state.picker.selected].sort());
      }
      closeEmployeePicker();
    });
    $('btn-new-client').addEventListener('click', () => {
      $('client-form-error').classList.add('hidden');
      $('client-form').reset();
      $('client-db-id').value = '';
      $('client-form-title').textContent = 'Add Client';
      $('client-import-card').classList.add('hidden');
      $('client-form-card').classList.remove('hidden');
    });
    $('btn-close-client-form').addEventListener('click', () => $('client-form-card').classList.add('hidden'));
    $('btn-cancel-client').addEventListener('click', () => $('client-form-card').classList.add('hidden'));
    $('btn-toggle-client-import').addEventListener('click', () => {
      $('client-import-result').classList.add('hidden');
      $('client-form-card').classList.add('hidden');
      $('client-import-card').classList.toggle('hidden');
    });
    $('btn-close-client-import').addEventListener('click', () => $('client-import-card').classList.add('hidden'));
    $('client-csv-file').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      $('client-csv-text').value = await file.text();
    });
    $('client-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('client-form-error').classList.add('hidden');
      const btn = $('btn-save-client');
      btn.disabled = true;
      try {
        const dbId = $('client-db-id').value.trim();
        const payload = {
          phone: $('client-phone').value.trim(),
          email: $('client-email').value.trim(),
          name: $('client-name').value.trim(),
        };
        const url = dbId ? `/api/clients/${encodeURIComponent(dbId)}` : '/api/clients';
        await api(url, {
          method: dbId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        showToast(dbId ? 'Client updated' : 'Client saved');
        $('client-form-card').classList.add('hidden');
        $('client-form').reset();
        await refreshClients();
      } catch (err) {
        $('client-form-error').textContent = err.message;
        $('client-form-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    $('client-import-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const resultBox = $('client-import-result');
      resultBox.classList.add('hidden');
      const btn = $('btn-run-client-import');
      btn.disabled = true;
      try {
        const csv = $('client-csv-text').value;
        const data = await api('/api/clients/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ csv }),
        });
        const summary = `Imported: ${data.imported}, Updated: ${data.updated}, Skipped: ${data.skipped}`;
        resultBox.className = data.skipped > 0 ? 'alert alert-warn' : 'alert';
        resultBox.textContent = data.errors?.length ? `${summary} (${data.errors.slice(0, 3).join('; ')})` : summary;
        resultBox.classList.remove('hidden');
        showToast(summary);
        await refreshClients();
      } catch (err) {
        resultBox.className = 'alert alert-error';
        resultBox.textContent = err.message;
        resultBox.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    $('btn-refresh-clients').addEventListener('click', () => refreshClients().catch(() => {}));
    $('client-search').addEventListener('input', () => {
      window.clearTimeout($('client-search')._t);
      $('client-search')._t = window.setTimeout(() => refreshClients().catch(() => {}), 250);
    });
    $('lead-filter-type').addEventListener('change', () => refreshLeads().catch(() => {}));
    $('btn-refresh-leads').addEventListener('click', () => refreshLeads().catch(() => {}));

    $('btn-refresh-dm-settings').addEventListener('click', () => refreshDmSettings().catch(() => {}));
    $('dm-access-filter').addEventListener('change', () => refreshDmSettings().catch(() => {}));
    $('dm-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('dm-settings-error').classList.add('hidden');
      const btn = $('btn-save-dm-settings');
      btn.disabled = true;
      try {
        await api('/api/dm-settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dmSpokespersonId: $('dm-spokesperson-select').value || null,
            dmNotifyEmail: $('dm-notify-email').value.trim(),
          }),
        });
        showToast('DM settings saved');
        await refreshDmSettings();
      } catch (err) {
        $('dm-settings-error').textContent = err.message;
        $('dm-settings-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
    $('btn-new-dm-access').addEventListener('click', () => openDmAccessForm(null));
    $('btn-cancel-dm-access').addEventListener('click', () => $('dm-access-form').classList.add('hidden'));
    $('dm-access-all-profiles').addEventListener('change', updateDmScopePickerUi);
    $('btn-dm-pick-profiles').addEventListener('click', () => {
      openEmployeePicker({
        groupName: $('dm-access-phone').value.trim() || 'DM User',
        initialIds: state.dmAssignedIds,
        onApply: (ids) => {
          state.dmAssignedIds = ids;
          updateDmScopePickerUi();
        },
      });
    });
    $('dm-access-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('dm-access-form-error').classList.add('hidden');
      const btn = $('btn-save-dm-access');
      btn.disabled = true;
      try {
        const entryId = $('dm-access-id').value.trim();
        const showAll = $('dm-access-all-profiles').checked;
        if (!showAll && state.dmAssignedIds.length === 0) {
          throw new Error('Select at least 1 profile, or check "Allow all active profiles".');
        }
        const payload = {
          name: $('dm-access-name').value.trim(),
          email: $('dm-access-email').value.trim(),
          status: $('dm-access-status').value,
          showAllCandidates: showAll,
          assignedCandidateIds: showAll ? [] : state.dmAssignedIds,
          spokespersonId: $('dm-access-spokesperson').value || null,
        };
        if (entryId) {
          const result = await api(`/api/dm-settings/access/${encodeURIComponent(entryId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          if (result?.notification?.sent) {
            showToast('DM access updated — WhatsApp notification sent');
          } else if (result?.notification) {
            showToast(
              `DM access updated, but WhatsApp notification failed: ${result.notification.reason || 'Unavailable'}`,
              true,
            );
          } else {
            showToast('DM access updated');
          }
        } else {
          const result = await api('/api/dm-settings/access', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ...payload,
              phone: $('dm-access-phone').value.trim(),
            }),
          });
          if (result?.notification?.sent) {
            showToast('DM number saved — WhatsApp notification sent');
          } else if (result?.notification) {
            showToast(
              `DM number saved, but WhatsApp notification failed: ${result.notification.reason || 'Unavailable'}`,
              true,
            );
          } else {
            showToast('DM number saved');
          }
        }
        $('dm-access-form').classList.add('hidden');
        await refreshDmSettings();
      } catch (err) {
        $('dm-access-form-error').textContent = err.message;
        $('dm-access-form-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  async function init() {
    wireEvents();
    try {
      await api('/api/auth/me');
      showApp();
    } catch {
      showLogin();
    }
  }

  init();
})();
