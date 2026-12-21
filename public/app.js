(() => {
  'use strict';

  const state = {
    authenticated: false,
    pollTimer: null,
    previewObjectUrl: null,
    candidates: [],
    currentRep: null,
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

  function openCandidateForm(candidate = null) {
    revokePreviewUrl();
    $('cand-form-error').classList.add('hidden');
    $('candidate-form').reset();

    if (candidate) {
      $('candidate-form-title').textContent = `Edit ${candidate.candidateId}`;
      $('cand-db-id').value = candidate._id;
      $('cand-id').value = candidate.candidateId || '';
      $('cand-name').value = candidate.name || '';
      $('cand-title').value = candidate.title || '';
      $('cand-role-label').value = candidate.roleLabel || '';
      $('cand-modules').value = (candidate.modules || []).join(', ');
      $('cand-exp-min').value = candidate.experienceYearsMin ?? '';
      $('cand-exp-label').value = candidate.serviceNowExperience || '';
      $('cand-availability').value = candidate.availability || '';
      $('cand-location').value = candidate.location || '';
      $('cand-shift').value = candidate.workShift || '';
      $('cand-certs').value = (candidate.certifications || []).join(', ');
      $('cand-role-tags').value = (candidate.roleTags || []).join(', ');
      $('cand-summary').value = candidate.summary || '';
      $('cand-image-url').value = candidate.cvImageUrl || '';
      $('cand-active').checked = candidate.active !== false;

      if (candidate.cvImageUrl) {
        $('cand-preview-img').src = candidate.cvImageUrl;
        $('cand-preview-note').textContent = 'Current uploaded CV image';
        $('cand-preview-wrap').classList.remove('hidden');
      } else {
        $('cand-preview-wrap').classList.add('hidden');
      }
    } else {
      $('candidate-form-title').textContent = 'Add Employee';
      $('cand-db-id').value = '';
      $('cand-active').checked = true;
      $('cand-preview-wrap').classList.add('hidden');
    }

    $('candidate-form-card').classList.remove('hidden');
    $('candidate-form-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeCandidateForm() {
    revokePreviewUrl();
    $('candidate-form-card').classList.add('hidden');
    $('candidate-form').reset();
  }

  async function refreshCandidates() {
    const container = $('candidates-list');
    let data;
    try {
      data = await api('/api/candidates');
    } catch (err) {
      container.textContent = '';
      container.appendChild(el('p', 'muted', err.message));
      return;
    }

    state.candidates = data.candidates || [];
    container.textContent = '';

    if (state.candidates.length === 0) {
      container.appendChild(
        el('p', 'muted', 'No employee profiles yet. Click "+ Add Employee" or run `npm run seed`.'),
      );
      return;
    }

    for (const c of state.candidates) {
      const card = el('article', 'cand-card');
      if (c.cvImageUrl) {
        const img = el('img', 'cand-thumb');
        img.src = c.cvImageUrl;
        img.alt = `${c.candidateId} CV`;
        card.appendChild(img);
      } else {
        card.appendChild(el('div', 'cand-thumb-empty', 'No CV image uploaded yet'));
      }

      const body = el('div', 'cand-body');
      const top = el('div', 'cand-top');
      top.appendChild(el('strong', '', `${c.candidateId} — ${c.name}`));
      top.appendChild(
        el('span', `pill ${c.active !== false ? 'pill-ok' : 'pill-muted'}`, c.active !== false ? 'Active' : 'Hidden'),
      );
      body.appendChild(top);
      body.appendChild(el('div', 'muted', `${c.title || c.roleLabel || 'Specialist'} • ${c.serviceNowExperience || `${c.experienceYearsMin}+ yrs`}`));
      body.appendChild(el('div', '', `Modules: ${(c.modules || []).join(', ') || '—'}`));
      body.appendChild(el('div', 'muted', `Availability: ${c.availability || '—'} | ${c.location || '—'}`));
      if (c.certifications?.length) {
        body.appendChild(el('div', 'muted', `Certs: ${c.certifications.join(', ')}`));
      }
      card.appendChild(body);

      const actions = el('div', 'cand-actions');
      const editBtn = el('button', 'btn btn-ghost btn-sm', 'Edit');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openCandidateForm(c));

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

      card.appendChild(actions);
      container.appendChild(card);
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
      if (lead.queryText) detailParts.push(`Query: ${lead.queryText}`);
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
        formData.append('candidateId', $('cand-id').value.trim());
        formData.append('name', $('cand-name').value.trim());
        formData.append('title', $('cand-title').value.trim());
        formData.append('roleLabel', $('cand-role-label').value.trim());
        formData.append('modules', $('cand-modules').value.trim());
        formData.append('experienceYearsMin', $('cand-exp-min').value.trim());
        formData.append('serviceNowExperience', $('cand-exp-label').value.trim());
        formData.append('availability', $('cand-availability').value.trim());
        formData.append('location', $('cand-location').value.trim());
        formData.append('workShift', $('cand-shift').value.trim());
        formData.append('certifications', $('cand-certs').value.trim());
        formData.append('roleTags', $('cand-role-tags').value.trim());
        formData.append('summary', $('cand-summary').value.trim());
        formData.append('active', String($('cand-active').checked));

        const imageFile = $('cand-image').files?.[0];
        if (imageFile) {
          formData.append('image', imageFile);
        } else {
          formData.append('cvImageUrl', $('cand-image-url').value.trim());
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

    $('lead-filter-type').addEventListener('change', () => refreshLeads().catch(() => {}));
    $('btn-refresh-leads').addEventListener('click', () => refreshLeads().catch(() => {}));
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
