/**
 * EXODO — Pantalla Dedicada de Gestión de Usuarios y Permisos (RF-15)
 * Exclusiva para Administrador: listar usuarios, cambiar roles (5 niveles) y modificar contraseñas en Supabase.
 */

const ALL_ROLES = ['Administrador', 'Diseñador', 'Producción', 'Ventas', 'cliente'];
const ADMIN_TOKEN_STORAGE_KEY = 'exodo_admin_session_token';
const SHARED_SESSION_STORAGE_KEY = 'atelier_auth_session';
const MODAL_DISMISSED_KEY = 'exodo_login_modal_dismissed';

function stripAccents(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeRoleKey(role) {
    const k = stripAccents(role).trim().toLowerCase();
    if (k === 'administrador' || k === 'admin') return 'administrador';
    if (k === 'disenador' || k === 'designer') return 'disenador';
    if (k === 'produccion' || k === 'production') return 'produccion';
    if (k === 'ventas' || k === 'sales') return 'ventas';
    return 'cliente';
}

function toCanonicalRole(role) {
    const map = {
        administrador: 'Administrador',
        disenador: 'Diseñador',
        produccion: 'Producción',
        ventas: 'Ventas',
        cliente: 'cliente'
    };
    return map[normalizeRoleKey(role)] || 'cliente';
}

function isAdminRole(role) {
    return normalizeRoleKey(role) === 'administrador';
}

function isStaffRole(role) {
    return ['administrador', 'disenador', 'produccion', 'ventas'].includes(normalizeRoleKey(role));
}

function getApiUrl(endpointPath) {
    const { protocol, hostname, port } = window.location;
    if (protocol === 'file:') return `http://localhost:3000${endpointPath}`;
    if ((hostname === 'localhost' || hostname === '127.0.0.1') && port && port !== '3000') {
        return `http://localhost:3000${endpointPath}`;
    }
    return endpointPath;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatDateTime(isoString) {
    if (!isoString) return '—';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;
    return d.toLocaleDateString('es-MX', {
        year: 'numeric',
        month: 'short',
        day: '2-digit'
    });
}

function getStoredSharedSession() {
    try {
        const raw = localStorage.getItem(SHARED_SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && parsed.user && parsed.user.email ? parsed : null;
    } catch (_) {
        return null;
    }
}

function resolveInitialToken() {
    const direct = sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
    if (direct) return direct;
    const shared = getStoredSharedSession();
    if (shared && shared.token && isAdminRole(shared.user?.role)) {
        sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, shared.token);
        return shared.token;
    }
    return null;
}

const state = {
    token: resolveInitialToken(),
    currentUser: null,
    users: [],
    searchQuery: '',
    passwordTargetUser: null
};

document.addEventListener('DOMContentLoaded', () => {
    bindToolbarAndLogout();
    bindPasswordModalEvents();
    verifyAdminAccessOnBoot();
});

async function apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }
    const token = state.token || resolveInitialToken();
    if (token) {
        state.token = token;
        headers['Authorization'] = `Bearer ${token}`;
    }
    return fetch(getApiUrl(url), {
        ...options,
        headers,
        credentials: 'include'
    });
}

function showToast(message, durationMs = 3800) {
    const toast = document.getElementById('admin-toast');
    if (!toast) return;
    toast.textContent = message;
    toast.hidden = false;
    toast.classList.remove('is-hidden');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => {
        toast.classList.add('is-hidden');
        toast.hidden = true;
    }, durationMs);
}

function denyAndRedirect(message, targetUrl) {
    const guardView = document.getElementById('users-guard-view');
    const mainView = document.getElementById('users-main-view');
    const userBar = document.getElementById('admin-user-bar');
    const eyebrow = document.getElementById('users-guard-eyebrow');
    const title = document.getElementById('users-guard-title');
    const msgEl = document.getElementById('users-guard-message');
    const actions = document.getElementById('users-guard-actions');
    const link = document.getElementById('users-guard-redirect-link');

    if (mainView) {
        mainView.classList.add('is-hidden');
        mainView.hidden = true;
    }
    if (userBar) {
        userBar.classList.add('is-hidden');
        userBar.hidden = true;
    }
    if (guardView) {
        guardView.hidden = false;
        guardView.classList.remove('is-hidden');
    }
    if (eyebrow) eyebrow.textContent = 'ACCESO RESTRINGIDO';
    if (title) title.textContent = 'Acceso denegado';
    if (msgEl) msgEl.textContent = message;
    if (link) {
        link.href = targetUrl;
        link.textContent = targetUrl.includes('admin.html') ? 'Volver al Panel →' : 'Ir al inicio →';
    }
    if (actions) {
        actions.hidden = false;
        actions.classList.remove('is-hidden');
    }

    setTimeout(() => {
        window.location.replace(targetUrl);
    }, 1300);
}

async function verifyAdminAccessOnBoot() {
    try {
        const res = await apiFetch('/api/admin/session');
        if (!res.ok) {
            denyAndRedirect(
                'Debes iniciar sesión con una cuenta de Administrador para gestionar usuarios. Redirigiendo...',
                '../home/index.html?auth_required=admin'
            );
            return;
        }
        const data = await res.json().catch(() => ({}));
        if (!data.authenticated || !data.user) {
            denyAndRedirect(
                'Sesión no válida. Redirigiendo al inicio...',
                '../home/index.html?auth_required=admin'
            );
            return;
        }
        if (!isAdminRole(data.user.role)) {
            const target = isStaffRole(data.user.role) ? 'admin.html' : '../home/index.html';
            denyAndRedirect(
                'Esta sección es exclusiva para el rol Administrador. Redirigiendo...',
                target
            );
            return;
        }

        state.currentUser = data.user;
        unlockUsersView(data.user, data.database);
        await loadUsers();
    } catch (_) {
        denyAndRedirect(
            'No se pudo verificar tu sesión de Administrador. Redirigiendo al inicio...',
            '../home/index.html?auth_required=admin'
        );
    }
}

function unlockUsersView(user, dbMode) {
    const guardView = document.getElementById('users-guard-view');
    const mainView = document.getElementById('users-main-view');
    const userBar = document.getElementById('admin-user-bar');
    const emailPill = document.getElementById('admin-user-email');
    const dbBadge = document.getElementById('admin-db-badge');

    if (guardView) {
        guardView.classList.add('is-hidden');
        guardView.hidden = true;
    }
    if (mainView) {
        mainView.hidden = false;
        mainView.classList.remove('is-hidden');
    }
    if (userBar) {
        userBar.hidden = false;
        userBar.classList.remove('is-hidden');
    }
    if (emailPill && user) {
        emailPill.textContent = `${user.email} (Administrador)`;
    }
    if (dbBadge && dbMode) {
        dbBadge.textContent = dbMode === 'supabase_postgresql' ? 'Supabase PostgreSQL' : 'PostgreSQL / Local';
    }
}

function bindToolbarAndLogout() {
    const searchInput = document.getElementById('users-search-input');
    const refreshBtn = document.getElementById('btn-refresh-users');
    const logoutBtn = document.getElementById('btn-admin-logout');

    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            state.searchQuery = e.target.value.trim().toLowerCase();
            renderUsersTable();
        });
    }

    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            await loadUsers();
            showToast('Directorio de usuarios actualizado desde Supabase.');
        });
    }

    if (logoutBtn) {
        logoutBtn.addEventListener('click', async () => {
            try {
                await apiFetch('/api/admin/logout', { method: 'POST' });
            } catch (_) {}
            sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
            sessionStorage.removeItem(MODAL_DISMISSED_KEY);
            localStorage.removeItem(SHARED_SESSION_STORAGE_KEY);
            window.location.href = '../home/index.html';
        });
    }
}

async function loadUsers() {
    const tbody = document.getElementById('users-directory-tbody');
    try {
        const res = await apiFetch('/api/admin/users');
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            if (res.status === 401 || res.status === 403) {
                denyAndRedirect(data.error || 'Sin permisos de Administrador.', 'admin.html');
                return;
            }
            if (tbody) tbody.innerHTML = `<tr><td colspan="4">${escapeHtml(data.error || 'Error al cargar usuarios.')}</td></tr>`;
            showToast(data.error || 'No se pudieron cargar los usuarios.', 4500);
            return;
        }
        state.users = Array.isArray(data.users) ? data.users : [];
        renderUserKPIs();
        renderUsersTable();
    } catch (_) {
        if (tbody) tbody.innerHTML = '<tr><td colspan="4">Error de conexión al consultar Supabase.</td></tr>';
        showToast('Error de conexión con el servidor.', 4500);
    }
}

function renderUserKPIs() {
    const total = state.users.length;
    const admins = state.users.filter(u => normalizeRoleKey(u.role) === 'administrador').length;
    const staff = state.users.filter(u => ['disenador', 'produccion', 'ventas'].includes(normalizeRoleKey(u.role))).length;
    const clients = state.users.filter(u => normalizeRoleKey(u.role) === 'cliente').length;

    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    };
    setVal('kpi-users-total', total);
    setVal('kpi-users-admins', admins);
    setVal('kpi-users-staff', staff);
    setVal('kpi-users-clients', clients);
}

function isSelfAccount(user) {
    if (!state.currentUser || !user) return false;
    return (
        String(user.id) === String(state.currentUser.id) ||
        String(user.email || '').toLowerCase() === String(state.currentUser.email || '').toLowerCase()
    );
}

function renderUsersTable() {
    const tbody = document.getElementById('users-directory-tbody');
    if (!tbody) return;

    const q = state.searchQuery;
    const filtered = state.users.filter(u => {
        if (!q) return true;
        return (
            String(u.name || '').toLowerCase().includes(q) ||
            String(u.email || '').toLowerCase().includes(q) ||
            String(u.role || '').toLowerCase().includes(q)
        );
    });

    if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="4">No se encontraron usuarios para los criterios de búsqueda.</td></tr>';
        return;
    }

    tbody.innerHTML = filtered.map(u => {
        const canonical = toCanonicalRole(u.role);
        const self = isSelfAccount(u);
        const provider = u.provider || u.authProvider || 'local';
        const roleOptions = ALL_ROLES.map(r => {
            const selected = normalizeRoleKey(r) === normalizeRoleKey(canonical) ? 'selected' : '';
            return `<option value="${escapeHtml(r)}" ${selected}>${escapeHtml(r)}</option>`;
        }).join('');

        return `
            <tr>
                <td>
                    <strong>${escapeHtml(u.name || 'Usuario')}</strong>
                    ${self ? '<span class="badge-ok" style="margin-left:6px;">Tú</span>' : ''}
                    <span class="sub-meta">Alta: ${escapeHtml(formatDateTime(u.created_at || u.createdAt))}</span>
                </td>
                <td>
                    <strong>${escapeHtml(u.email || '')}</strong>
                    <span class="sub-meta">Acceso: ${escapeHtml(provider)}</span>
                </td>
                <td>
                    <div class="role-action-row">
                        <select
                            class="stage-select"
                            id="role-select-${escapeHtml(u.id)}"
                            ${self ? 'disabled title="No puedes cambiar tu propio rol de Administrador"' : ''}
                            aria-label="Seleccionar rol"
                        >
                            ${roleOptions}
                        </select>
                        <button
                            type="button"
                            class="btn-small"
                            data-save-role-id="${escapeHtml(u.id)}"
                            ${self ? 'disabled title="Protegido: sesión actual"' : ''}
                        >
                            Guardar rol
                        </button>
                    </div>
                </td>
                <td>
                    <button
                        type="button"
                        class="btn-outline"
                        data-change-pwd-id="${escapeHtml(u.id)}"
                    >
                        Cambiar contraseña
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('[data-save-role-id]').forEach(btn => {
        btn.addEventListener('click', () => {
            const userId = btn.getAttribute('data-save-role-id');
            const selectEl = document.getElementById(`role-select-${userId}`);
            if (selectEl) saveUserRole(userId, selectEl.value, btn);
        });
    });

    tbody.querySelectorAll('[data-change-pwd-id]').forEach(btn => {
        btn.addEventListener('click', () => {
            const userId = btn.getAttribute('data-change-pwd-id');
            const target = state.users.find(u => String(u.id) === String(userId));
            if (target) openPasswordModal(target);
        });
    });
}

async function saveUserRole(userId, role, triggerBtn) {
    const target = state.users.find(u => String(u.id) === String(userId));
    if (target && isSelfAccount(target) && !isAdminRole(role)) {
        showToast('No puedes quitarte tu propio rol de Administrador.', 4500);
        renderUsersTable();
        return;
    }

    const originalText = triggerBtn ? triggerBtn.textContent : 'Guardar rol';
    if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = 'Guardando...';
    }

    try {
        const res = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
            method: 'PATCH',
            body: JSON.stringify({ role })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            showToast(data.error || `Error HTTP ${res.status} al actualizar rol.`, 5000);
            renderUsersTable();
            return;
        }

        const idx = state.users.findIndex(u => String(u.id) === String(userId));
        if (idx !== -1 && data.user) {
            state.users[idx] = { ...state.users[idx], ...data.user };
        }
        renderUserKPIs();
        renderUsersTable();
        showToast(data.message || `Rol actualizado a "${role}" en Supabase.`);
    } catch (_) {
        showToast('Error de conexión al actualizar el rol.', 4500);
        renderUsersTable();
    } finally {
        if (triggerBtn) {
            triggerBtn.disabled = false;
            triggerBtn.textContent = originalText;
        }
    }
}

// ============================================================================
// MODAL DE CAMBIO DE CONTRASEÑA (PATCH /api/admin/users/:id/password)
// ============================================================================
function showPwdModalError(msg) {
    const el = document.getElementById('pwd-modal-error');
    if (!el) return;
    if (!msg) {
        el.textContent = '';
        el.hidden = true;
        el.classList.add('is-hidden');
        return;
    }
    el.textContent = msg;
    el.hidden = false;
    el.classList.remove('is-hidden');
}

function openPasswordModal(user) {
    state.passwordTargetUser = user;
    const modal = document.getElementById('password-modal');
    const info = document.getElementById('pwd-modal-user-info');
    const form = document.getElementById('change-password-form');
    const pwdInput = document.getElementById('new-user-password');
    const toggleBtn = document.getElementById('btn-toggle-new-pwd');

    if (form) form.reset();
    if (pwdInput) pwdInput.type = 'password';
    if (toggleBtn) toggleBtn.textContent = 'Ver';
    showPwdModalError('');

    if (info) {
        info.innerHTML = `
            <strong>${escapeHtml(user.name || 'Usuario')}</strong><br>
            <span class="sub-meta">${escapeHtml(user.email || '')} • Rol: ${escapeHtml(toCanonicalRole(user.role))}</span>
        `;
    }

    if (modal) {
        modal.hidden = false;
        modal.classList.remove('is-hidden');
    }
    setTimeout(() => pwdInput?.focus(), 60);
}

function closePasswordModal() {
    state.passwordTargetUser = null;
    const modal = document.getElementById('password-modal');
    if (modal) {
        modal.classList.add('is-hidden');
        modal.hidden = true;
    }
    showPwdModalError('');
}

function bindPasswordModalEvents() {
    const modal = document.getElementById('password-modal');
    const closeBtn = document.getElementById('btn-close-pwd-modal');
    const cancelBtn = document.getElementById('btn-cancel-pwd-modal');
    const toggleBtn = document.getElementById('btn-toggle-new-pwd');
    const pwdInput = document.getElementById('new-user-password');
    const form = document.getElementById('change-password-form');

    if (closeBtn) closeBtn.addEventListener('click', closePasswordModal);
    if (cancelBtn) cancelBtn.addEventListener('click', closePasswordModal);
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closePasswordModal();
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal && !modal.classList.contains('is-hidden')) {
            closePasswordModal();
        }
    });

    if (toggleBtn && pwdInput) {
        toggleBtn.addEventListener('click', () => {
            const isPwd = pwdInput.type === 'password';
            pwdInput.type = isPwd ? 'text' : 'password';
            toggleBtn.textContent = isPwd ? 'Ocultar' : 'Ver';
        });
    }

    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            showPwdModalError('');
            if (!state.passwordTargetUser) return;

            const newPassword = document.getElementById('new-user-password').value;
            const confirmPassword = document.getElementById('confirm-user-password').value;
            const submitBtn = document.getElementById('btn-save-pwd-modal');

            if (!newPassword || newPassword.length < 6) {
                showPwdModalError('La contraseña debe tener al menos 6 caracteres.');
                return;
            }
            if (newPassword !== confirmPassword) {
                showPwdModalError('Las contraseñas no coinciden.');
                return;
            }

            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = 'Guardando...';
            }

            try {
                const targetId = state.passwordTargetUser.id;
                const res = await apiFetch(`/api/admin/users/${encodeURIComponent(targetId)}/password`, {
                    method: 'PATCH',
                    body: JSON.stringify({ password: newPassword })
                });
                const data = await res.json().catch(() => ({}));

                if (!res.ok || !data.success) {
                    showPwdModalError(data.error || `Error HTTP ${res.status} al actualizar la contraseña.`);
                    return;
                }

                const targetEmail = state.passwordTargetUser.email;
                closePasswordModal();
                showToast(data.message || `Contraseña de ${targetEmail} actualizada correctamente.`);
            } catch (_) {
                showPwdModalError('Error de conexión con el servidor al actualizar la contraseña.');
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.textContent = 'Guardar contraseña';
                }
            }
        });
    }
}
