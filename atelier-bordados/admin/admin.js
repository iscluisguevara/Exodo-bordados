/**
 * EXODO — Panel Gerencial y Gestión de Pedidos
 * Seguridad: Sin credenciales ni secretos en el cliente. Toda operación requiere sesión válida de Administrador.
 */

const STAGES = [
    'Cotización',
    'Diseño aprobado',
    'En producción',
    'En bordado o impresión',
    'Empaque',
    'Enviado',
    'Entregado'
];

const ALL_ROLES = ['Administrador', 'Diseñador', 'Producción', 'Ventas', 'cliente'];

const ROLE_ALLOWED_TABS = {
    administrador: ['orders', 'quotes', 'products', 'inventory', 'coupons', 'users', 'reports'],
    disenador: ['orders', 'quotes'],
    produccion: ['orders', 'inventory'],
    ventas: ['orders', 'quotes', 'products', 'coupons', 'reports']
};

const ROLE_ALLOWED_KPIS = {
    administrador: ['sales', 'orders', 'production', 'stock', 'quotes', 'clients'],
    disenador: ['orders', 'production', 'quotes'],
    produccion: ['orders', 'production', 'delivered', 'stock'],
    ventas: ['sales', 'orders', 'quotes', 'clients']
};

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
    if (protocol === 'file:') {
        return `http://localhost:3000${endpointPath}`;
    }
    if ((hostname === 'localhost' || hostname === '127.0.0.1') && port && port !== '3000') {
        return `http://localhost:3000${endpointPath}`;
    }
    return endpointPath;
}

function getStoredSharedSession() {
    try {
        const raw = localStorage.getItem(SHARED_SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.user && parsed.user.email) {
            return parsed;
        }
    } catch (_) {}
    return null;
}

function resolveInitialAdminToken() {
    const directToken = sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
    if (directToken) return directToken;
    const shared = getStoredSharedSession();
    if (shared && shared.token && isStaffRole(shared.user?.role)) {
        sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, shared.token);
        return shared.token;
    }
    return null;
}

let adminState = {
    token: resolveInitialAdminToken(),
    user: null,
    dashboard: null,
    salesReport: null,
    reportFilters: { from: '', to: '' },
    orders: [],
    products: [],
    inventory: [],
    inventoryProducts: [],
    lowStockAlerts: [],
    coupons: [],
    quotes: [],
    users: [],
    usersSearchQuery: '',
    stageFilter: 'ALL',
    searchQuery: '',
    activeModalFolio: null,
    editingProductId: null
};

document.addEventListener('DOMContentLoaded', () => {
    setupLoginGate();
    setupTabs();
    setupOrdersToolbar();
    setupModalEvents();
    setupForms();
    verifyAdminSessionOnBoot();
});

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatCurrency(amount) {
    const num = Number(amount) || 0;
    return `$${num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MXN`;
}

function formatDateTime(isoString) {
    if (!isoString) return '—';
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;
    return d.toLocaleDateString('es-MX', {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    });
}

function getOrderTotal(order) {
    if (typeof order.total !== 'undefined') return Number(order.total) || 0;
    if (order.pricing && typeof order.pricing.total !== 'undefined') return Number(order.pricing.total) || 0;
    if (order.order && typeof order.order.price !== 'undefined') return Number(order.order.price) || 0;
    return 0;
}

function getOrderStage(order) {
    const raw = String(order.status || order.production_stage || 'Cotización').trim();
    if (STAGES.includes(raw)) return raw;
    if (stripAccents(raw).toLowerCase() === 'bordado/impresion') return 'En bordado o impresión';
    const match = STAGES.find(s => stripAccents(s).toLowerCase() === stripAccents(raw).toLowerCase());
    return match || 'Cotización';
}

function getOrderFolio(order) {
    return order.folio || order.orderId || String(order.id || '');
}

async function apiFetch(url, options = {}) {
    const headers = {
        ...(options.headers || {})
    };
    if (options.body && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }
    const activeToken = adminState.token || resolveInitialAdminToken();
    if (activeToken) {
        adminState.token = activeToken;
        headers['Authorization'] = `Bearer ${activeToken}`;
    }

    const response = await fetch(getApiUrl(url), {
        ...options,
        headers,
        credentials: 'include'
    });

    if (response.status === 401 || response.status === 403) {
        if (!url.includes('/api/admin/login') && !url.includes('/api/admin/session')) {
            denyAdminAccessAndRedirect('Tu sesión administrativa expiró o no tiene permisos. Redirigiendo al inicio...', true);
        }
    }

    return response;
}

function showToast(message, durationMs = 3400) {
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

// ============================================================================
// 1. AUTENTICACIÓN Y BLOQUEO DE PANEL ADMINISTRATIVO
// ============================================================================
function setupLoginGate() {
    const loginForm = document.getElementById('admin-login-form');
    const toggleBtn = document.getElementById('btn-toggle-password');
    const passwordInput = document.getElementById('admin-password');
    const logoutBtn = document.getElementById('btn-admin-logout');

    if (toggleBtn && passwordInput) {
        toggleBtn.addEventListener('click', () => {
            const isPassword = passwordInput.type === 'password';
            passwordInput.type = isPassword ? 'text' : 'password';
            toggleBtn.textContent = isPassword ? 'Ocultar' : 'Ver';
        });
    }

    if (loginForm) {
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const emailInput = document.getElementById('admin-email');
            const submitBtn = document.getElementById('btn-admin-submit');
            const email = emailInput.value.trim();
            const password = passwordInput.value;

            if (!email || !password) {
                showLoginError('Por favor ingresa tu correo y contraseña de Administrador.');
                return;
            }

            hideLoginError();
            submitBtn.disabled = true;
            submitBtn.textContent = 'Verificando credenciales...';

            try {
                const res = await fetch(getApiUrl('/api/admin/login'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({ email, password })
                });
                const data = await res.json().catch(() => ({}));

                if (!res.ok || !data.success || !isStaffRole(data.user?.role)) {
                    showLoginError(data.error || 'No fue posible iniciar sesión en el panel operativo.');
                    return;
                }

                adminState.token = data.token;
                adminState.user = data.user;
                sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, data.token);
                localStorage.setItem(SHARED_SESSION_STORAGE_KEY, JSON.stringify({
                    user: data.user,
                    token: data.token,
                    verifiedByServer: true
                }));
                loginForm.reset();

                unlockAdminPanel(data.user);
                await loadAllDashboardData();
                showToast(`Bienvenido, ${data.user.name || data.user.email}`);
            } catch (_) {
                showLoginError('Error de conexión con el servidor. Verifica que el backend esté activo.');
            } finally {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Ingresar al Panel';
            }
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

function denyAdminAccessAndRedirect(message, requireAdminPrompt = false) {
    adminState.token = null;
    adminState.user = null;
    adminState.orders = [];
    sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);

    const guardView = document.getElementById('admin-guard-view');
    const guardEyebrow = document.getElementById('admin-guard-eyebrow');
    const guardTitle = document.getElementById('admin-guard-title');
    const guardMsg = document.getElementById('admin-guard-message');
    const guardActions = document.getElementById('admin-guard-actions');
    const redirectLink = document.getElementById('admin-guard-redirect-link');
    const loginView = document.getElementById('admin-login-view');
    const dashboardView = document.getElementById('admin-dashboard-view');
    const userBar = document.getElementById('admin-user-bar');

    if (dashboardView) {
        dashboardView.classList.add('is-hidden');
        dashboardView.hidden = true;
    }
    if (userBar) {
        userBar.classList.add('is-hidden');
        userBar.hidden = true;
    }
    if (loginView) {
        loginView.classList.add('is-hidden');
        loginView.hidden = true;
    }

    const targetUrl = requireAdminPrompt
        ? '../home/index.html?auth_required=admin'
        : '../home/index.html';

    if (guardView) {
        guardView.hidden = false;
        guardView.classList.remove('is-hidden');
    }
    if (guardEyebrow) guardEyebrow.textContent = 'ACCESO RESTRINGIDO';
    if (guardTitle) guardTitle.textContent = 'Acceso denegado';
    if (guardMsg) guardMsg.textContent = message;
    if (redirectLink) {
        redirectLink.href = targetUrl;
        redirectLink.textContent = requireAdminPrompt
            ? 'Ir al inicio e iniciar sesión →'
            : 'Volver a la tienda →';
    }
    if (guardActions) {
        guardActions.hidden = false;
        guardActions.classList.remove('is-hidden');
    }

    setTimeout(() => {
        window.location.replace(targetUrl);
    }, 1600);
}

async function verifyAdminSessionOnBoot() {
    const sharedSession = getStoredSharedSession();
    // Si hay sesión activa en el navegador con rol de cliente (no staff), bloquear inmediatamente
    if (sharedSession && sharedSession.user && !isStaffRole(sharedSession.user.role) && !adminState.token) {
        denyAdminAccessAndRedirect(
            'Tu cuenta tiene rol de cliente y no cuenta con permisos para el panel operativo. Redirigiendo a la tienda...',
            false
        );
        return;
    }

    try {
        const res = await apiFetch('/api/admin/session');
        if (!res.ok) {
            const isClientSession = Boolean(sharedSession && sharedSession.user && !isStaffRole(sharedSession.user.role));
            denyAdminAccessAndRedirect(
                isClientSession
                    ? 'Acceso denegado. Tu cuenta tiene rol de cliente y no tiene permisos para el panel interno. Redirigiendo a la tienda...'
                    : 'Acceso denegado. Debes iniciar sesión con una cuenta de equipo (Administrador, Diseñador, Producción o Ventas). Redirigiendo al inicio...',
                !isClientSession
            );
            return;
        }
        const data = await res.json();
        if (data && data.authenticated && isStaffRole(data.user?.role)) {
            adminState.user = data.user;
            if (adminState.token) {
                localStorage.setItem(SHARED_SESSION_STORAGE_KEY, JSON.stringify({
                    user: data.user,
                    token: adminState.token,
                    verifiedByServer: true
                }));
            }
            unlockAdminPanel(data.user, data.database);
            await loadAllDashboardData();
        } else {
            denyAdminAccessAndRedirect(
                'Acceso denegado. Esta sección es exclusiva para el equipo interno de EXODO. Redirigiendo al inicio...',
                true
            );
        }
    } catch (_) {
        denyAdminAccessAndRedirect(
            'No se pudo validar tu sesión del panel. Redirigiendo al inicio...',
            true
        );
    }
}

function showLoginError(msg) {
    const errBox = document.getElementById('admin-login-error');
    if (!errBox) return;
    errBox.textContent = msg;
    errBox.hidden = false;
    errBox.classList.remove('is-hidden');
}

function hideLoginError() {
    const errBox = document.getElementById('admin-login-error');
    if (!errBox) return;
    errBox.textContent = '';
    errBox.hidden = true;
    errBox.classList.add('is-hidden');
}

function unlockAdminPanel(user, dbMode) {
    const guardView = document.getElementById('admin-guard-view');
    const loginView = document.getElementById('admin-login-view');
    const dashboardView = document.getElementById('admin-dashboard-view');
    const userBar = document.getElementById('admin-user-bar');
    const emailPill = document.getElementById('admin-user-email');
    const dbBadge = document.getElementById('admin-db-badge');

    if (guardView) {
        guardView.classList.add('is-hidden');
        guardView.hidden = true;
    }
    if (loginView) {
        loginView.classList.add('is-hidden');
        loginView.hidden = true;
    }
    if (dashboardView) {
        dashboardView.hidden = false;
        dashboardView.classList.remove('is-hidden');
    }
    if (userBar) {
        userBar.hidden = false;
        userBar.classList.remove('is-hidden');
    }
    if (emailPill && user) {
        const displayName = user.name && user.name !== user.email ? `${user.name} (${user.email})` : user.email;
        emailPill.textContent = displayName;
    }
    const roleBadge = document.getElementById('admin-role-badge');
    if (roleBadge && user) {
        roleBadge.textContent = `Rol: ${toCanonicalRole(user.role)}`;
    }
    if (dbBadge && dbMode) {
        dbBadge.textContent = dbMode === 'supabase_postgresql' ? 'Supabase PostgreSQL' : 'PostgreSQL / Local';
    }
    applyRoleBasedVisibility(user?.role);
}

function applyRoleBasedVisibility(role) {
    const roleKey = normalizeRoleKey(role);
    const allowedTabs = ROLE_ALLOWED_TABS[roleKey] || ['orders'];
    const allowedKpis = ROLE_ALLOWED_KPIS[roleKey] || ['orders'];

    // Botón "Usuarios y Permisos" en el header visible únicamente para Administrador
    const navUsersLink = document.getElementById('nav-admin-users-link');
    if (navUsersLink) {
        const isAdmin = roleKey === 'administrador';
        navUsersLink.hidden = !isAdmin;
        navUsersLink.classList.toggle('is-hidden', !isAdmin);
    }

    // Visibilidad de tarjetas KPI superiores según rol
    document.querySelectorAll('.kpi-card[data-kpi]').forEach(card => {
        const kpiKey = card.getAttribute('data-kpi');
        const visible = allowedKpis.includes(kpiKey);
        card.classList.toggle('role-hidden', !visible);
        card.hidden = !visible;
    });

    // Visibilidad de pestañas según rol y activación de la primera permitida (Pedidos y Producción)
    let firstVisibleBtn = null;
    document.querySelectorAll('.tab-btn').forEach(btn => {
        const tabName = btn.dataset.tab;
        const allowed = allowedTabs.includes(tabName);
        btn.classList.toggle('role-hidden', !allowed);
        btn.hidden = !allowed;
        btn.classList.remove('active');
        if (allowed && !firstVisibleBtn) firstVisibleBtn = btn;
    });

    document.querySelectorAll('.tab-panel').forEach(panel => {
        const tabName = panel.id.replace(/^tab-/, '');
        const allowed = allowedTabs.includes(tabName);
        panel.classList.toggle('role-hidden', !allowed);
        panel.classList.remove('active');
    });

    if (firstVisibleBtn) {
        firstVisibleBtn.classList.add('active');
        const target = document.getElementById(`tab-${firstVisibleBtn.dataset.tab}`);
        if (target) target.classList.add('active');
    }
}

function lockAdminPanel(errorMessage = '') {
    adminState.token = null;
    adminState.user = null;
    adminState.orders = [];
    sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);

    const loginView = document.getElementById('admin-login-view');
    const dashboardView = document.getElementById('admin-dashboard-view');
    const userBar = document.getElementById('admin-user-bar');
    const ordersTbody = document.getElementById('orders-tbody');

    if (dashboardView) {
        dashboardView.classList.add('is-hidden');
        dashboardView.hidden = true;
    }
    if (userBar) {
        userBar.classList.add('is-hidden');
        userBar.hidden = true;
    }
    if (ordersTbody) {
        ordersTbody.innerHTML = '';
    }
    if (loginView) {
        loginView.hidden = false;
        loginView.classList.remove('is-hidden');
    }
    closeOrderModal();
    if (errorMessage) {
        showLoginError(errorMessage);
    }
}

// ============================================================================
// 2. CARGA DE DATOS PROTEGIDOS Y RENDERIZADO DEL PANEL
// ============================================================================
function setupTabs() {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
            btn.classList.add('active');
            const targetPanel = document.getElementById(`tab-${btn.dataset.tab}`);
            if (targetPanel) targetPanel.classList.add('active');
        });
    });
}

function setupOrdersToolbar() {
    const searchInput = document.getElementById('order-search-input');
    const stageFilter = document.getElementById('order-stage-filter');
    const refreshBtn = document.getElementById('btn-refresh-orders');

    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            adminState.searchQuery = e.target.value.trim().toLowerCase();
            renderOrders();
        });
    }

    if (stageFilter) {
        stageFilter.addEventListener('change', (e) => {
            adminState.stageFilter = e.target.value;
            renderStageSummaryBar();
            renderOrders();
        });
    }

    if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
            await loadAllDashboardData();
            showToast('Pedidos sincronizados.');
        });
    }

    const refreshQuotesBtn = document.getElementById('btn-refresh-quotes');
    if (refreshQuotesBtn) {
        refreshQuotesBtn.addEventListener('click', async () => {
            await loadAllDashboardData();
            showToast('Cotizaciones sincronizadas.');
        });
    }

    const usersSearchInput = document.getElementById('users-search-input');
    if (usersSearchInput) {
        usersSearchInput.addEventListener('input', (e) => {
            adminState.usersSearchQuery = e.target.value.trim().toLowerCase();
            renderUsers();
        });
    }

    const refreshUsersBtn = document.getElementById('btn-refresh-users');
    if (refreshUsersBtn) {
        refreshUsersBtn.addEventListener('click', async () => {
            await loadAllDashboardData();
            showToast('Usuarios sincronizados desde Supabase.');
        });
    }

    const refreshInventoryBtn = document.getElementById('btn-refresh-inventory');
    if (refreshInventoryBtn) {
        refreshInventoryBtn.addEventListener('click', async () => {
            await loadAllDashboardData();
            showToast('Inventario sincronizado desde Supabase.');
        });
    }

    const salesFilterForm = document.getElementById('sales-report-filter-form');
    if (salesFilterForm) {
        salesFilterForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const fromVal = document.getElementById('report-from-date')?.value || '';
            const toVal = document.getElementById('report-to-date')?.value || '';
            if (fromVal && toVal && fromVal > toVal) {
                showToast('La fecha "Desde" no puede ser mayor que la fecha "Hasta".', 4000);
                return;
            }
            adminState.reportFilters = { from: fromVal, to: toVal };
            await fetchAndRenderSalesReport();
            showToast('Reporte de ventas actualizado.');
        });
    }

    const resetReportBtn = document.getElementById('btn-reset-sales-report');
    if (resetReportBtn) {
        resetReportBtn.addEventListener('click', async () => {
            const fromEl = document.getElementById('report-from-date');
            const toEl = document.getElementById('report-to-date');
            if (fromEl) fromEl.value = '';
            if (toEl) toEl.value = '';
            adminState.reportFilters = { from: '', to: '' };
            await fetchAndRenderSalesReport();
            showToast('Filtros de fechas limpiados.');
        });
    }
}

async function fetchDashboardMetrics() {
    if (!adminState.user) return null;
    const roleKey = normalizeRoleKey(adminState.user.role);
    if (!['administrador', 'ventas', 'produccion'].includes(roleKey)) return null;
    try {
        const res = await apiFetch('/api/admin/dashboard');
        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        if (data && data.success) {
            adminState.dashboard = data;
            renderKPIs();
            return data;
        }
    } catch (_) {}
    return null;
}

async function fetchAndRenderSalesReport() {
    if (!adminState.user) return null;
    const roleKey = normalizeRoleKey(adminState.user.role);
    if (!['administrador', 'ventas'].includes(roleKey)) return null;

    const params = new URLSearchParams();
    if (adminState.reportFilters.from) params.set('from', adminState.reportFilters.from);
    if (adminState.reportFilters.to) params.set('to', adminState.reportFilters.to);
    const qs = params.toString() ? `?${params.toString()}` : '';

    try {
        const res = await apiFetch(`/api/admin/reports/sales${qs}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            showToast(data.error || 'No se pudo cargar el reporte de ventas.', 4500);
            return null;
        }
        adminState.salesReport = data;
        renderSalesReportTables(data);
        return data;
    } catch (_) {
        showToast('Error de conexión al consultar reportes de ventas.', 4500);
        return null;
    }
}

async function loadAllDashboardData() {
    if (!adminState.user || !isStaffRole(adminState.user.role)) return;

    const roleKey = normalizeRoleKey(adminState.user.role);
    const allowedTabs = ROLE_ALLOWED_TABS[roleKey] || ['orders'];
    const canSeeDashboard = ['administrador', 'ventas', 'produccion'].includes(roleKey);
    const canSeeReports = allowedTabs.includes('reports');
    const canSeeQuotes = allowedTabs.includes('quotes') || canSeeReports;
    const canSeeProducts = allowedTabs.includes('products');
    const canSeeInventory = allowedTabs.includes('inventory');
    const canSeeCoupons = allowedTabs.includes('coupons');
    const canSeeUsers = roleKey === 'administrador';

    const reportParams = new URLSearchParams();
    if (adminState.reportFilters.from) reportParams.set('from', adminState.reportFilters.from);
    if (adminState.reportFilters.to) reportParams.set('to', adminState.reportFilters.to);
    const reportQs = reportParams.toString() ? `?${reportParams.toString()}` : '';

    const [dashboardPayload, salesReportPayload, orders, productsPayload, inventoryPayload, coupons, quotes, usersPayload] = await Promise.all([
        canSeeDashboard ? apiFetch('/api/admin/dashboard').then(r => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null),
        canSeeReports ? apiFetch(`/api/admin/reports/sales${reportQs}`).then(r => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null),
        apiFetch('/api/orders').then(r => r.ok ? r.json() : []).catch(() => []),
        canSeeProducts ? apiFetch('/api/admin/products').then(r => r.ok ? r.json() : { products: [] }).catch(() => ({ products: [] })) : Promise.resolve({ products: [] }),
        canSeeInventory ? apiFetch('/api/admin/inventory').then(r => r.ok ? r.json() : { products: [], materials: [], lowStockAlerts: [] }).catch(() => ({ products: [], materials: [], lowStockAlerts: [] })) : Promise.resolve({ products: [], materials: [], lowStockAlerts: [] }),
        canSeeCoupons ? apiFetch('/api/coupons').then(r => r.ok ? r.json() : []).catch(() => []) : Promise.resolve([]),
        canSeeQuotes ? apiFetch('/api/quotes').then(r => r.ok ? r.json() : []).catch(() => []) : Promise.resolve([]),
        canSeeUsers ? apiFetch('/api/admin/users').then(r => r.ok ? r.json() : { users: [] }).catch(() => ({ users: [] })) : Promise.resolve({ users: [] })
    ]);

    adminState.dashboard = dashboardPayload && dashboardPayload.success ? dashboardPayload : null;
    adminState.salesReport = salesReportPayload && salesReportPayload.success ? salesReportPayload : null;
    adminState.orders = Array.isArray(orders) ? orders : [];
    adminState.products = Array.isArray(productsPayload?.products)
        ? productsPayload.products
        : (Array.isArray(inventoryPayload?.products) ? inventoryPayload.products : []);
    adminState.inventory = Array.isArray(inventoryPayload?.materials) ? inventoryPayload.materials : [];
    adminState.inventoryProducts = Array.isArray(inventoryPayload?.products) ? inventoryPayload.products : adminState.products;
    adminState.lowStockAlerts = Array.isArray(inventoryPayload?.lowStockAlerts) ? inventoryPayload.lowStockAlerts : [];
    adminState.coupons = Array.isArray(coupons) ? coupons : [];
    adminState.quotes = Array.isArray(quotes) ? quotes : [];
    adminState.users = Array.isArray(usersPayload?.users) ? usersPayload.users : [];

    // Mostrar/ocultar controles de edición según rol
    const isAdmin = roleKey === 'administrador';
    const canEditStock = roleKey === 'administrador' || roleKey === 'produccion';
    const prodFormEl = document.getElementById('product-form');
    if (prodFormEl) prodFormEl.style.display = isAdmin ? '' : 'none';
    const matFormEl = document.getElementById('material-form');
    if (matFormEl) matFormEl.style.display = canEditStock ? '' : 'none';

    renderKPIs();
    renderStageSummaryBar();
    renderOrders();
    if (canSeeQuotes) renderQuotesPanel(adminState.quotes);
    if (canSeeProducts) renderProducts(adminState.products);
    if (canSeeInventory) renderInventory(adminState.inventory, adminState.inventoryProducts, adminState.lowStockAlerts);
    if (canSeeCoupons) renderCoupons(adminState.coupons);
    if (canSeeUsers) renderUsers();
    renderReports(adminState.orders, adminState.quotes);
}

function isPaidStatus(order) {
    const raw = String(order?.payment_status || order?.payment?.status || '').trim().toLowerCase();
    return ['pagado', 'pagado_simulado', 'approved', 'paid'].includes(raw);
}

function renderKPIs() {
    const orders = adminState.orders;
    const materials = adminState.inventory || [];
    const invProducts = adminState.inventoryProducts || adminState.products || [];
    const dbMetrics = adminState.dashboard;

    const now = new Date();
    const localOrdersThisMonth = orders.filter(o => {
        const d = new Date(o.created_at || o.createdAt || '');
        return !Number.isNaN(d.getTime()) && d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    }).length;
    const localTotalSales = orders.filter(isPaidStatus).reduce((acc, o) => acc + getOrderTotal(o), 0);
    const productionStagesSet = new Set(['Diseño aprobado', 'En producción', 'En bordado o impresión', 'Empaque']);
    const localInProduction = orders.filter(o => productionStagesSet.has(getOrderStage(o))).length;
    const localDelivered = orders.filter(o => getOrderStage(o) === 'Entregado').length;
    const localStock =
        invProducts.reduce((acc, p) => acc + (Number(p.stock) || 0), 0) +
        materials.reduce((acc, m) => acc + (Number(m.stock) || 0), 0);
    const localQuotes = (adminState.quotes || []).length;
    const localClients = new Set(
        orders.map(o => (o.customer_email || o.user?.email || '').toLowerCase()).filter(Boolean)
    ).size;

    const totalSales = dbMetrics ? Number(dbMetrics.totalSales) || 0 : localTotalSales;
    const ordersThisMonth = dbMetrics ? Number(dbMetrics.ordersThisMonth) || 0 : localOrdersThisMonth;
    const ordersInProduction = dbMetrics ? Number(dbMetrics.ordersInProduction) || 0 : localInProduction;
    const deliveredOrders = dbMetrics && dbMetrics.deliveredOrders !== undefined
        ? Number(dbMetrics.deliveredOrders) || 0
        : localDelivered;
    const availableInventory = dbMetrics ? Number(dbMetrics.availableInventory) || 0 : localStock;
    const pendingQuotes = dbMetrics ? Number(dbMetrics.pendingQuotes) || 0 : localQuotes;
    const registeredClients = dbMetrics ? Number(dbMetrics.registeredClients) || 0 : localClients;

    const salesEl = document.getElementById('kpi-sales');
    if (salesEl) salesEl.textContent = formatCurrency(totalSales);
    const ordersEl = document.getElementById('kpi-orders');
    if (ordersEl) ordersEl.textContent = ordersThisMonth;
    const prodEl = document.getElementById('kpi-production');
    if (prodEl) prodEl.textContent = ordersInProduction;
    const deliveredEl = document.getElementById('kpi-delivered');
    if (deliveredEl) deliveredEl.textContent = deliveredOrders;
    const stockEl = document.getElementById('kpi-stock');
    if (stockEl) stockEl.textContent = `${availableInventory.toLocaleString('es-MX')} u.`;
    const quotesEl = document.getElementById('kpi-quotes');
    if (quotesEl) quotesEl.textContent = pendingQuotes;
    const clientsEl = document.getElementById('kpi-clients');
    if (clientsEl) clientsEl.textContent = registeredClients;
}

function renderStageSummaryBar() {
    const bar = document.getElementById('stage-summary-bar');
    if (!bar) return;

    const counts = { ALL: adminState.orders.length };
    STAGES.forEach(s => { counts[s] = 0; });
    adminState.orders.forEach(o => {
        const st = getOrderStage(o);
        counts[st] = (counts[st] || 0) + 1;
    });

    const pills = [
        { key: 'ALL', label: 'Todos' },
        ...STAGES.map(s => ({ key: s, label: s }))
    ];

    bar.innerHTML = pills.map(p => {
        const isActive = adminState.stageFilter === p.key;
        return `
            <button type="button" class="stage-pill ${isActive ? 'active' : ''}" data-stage-pill="${escapeHtml(p.key)}">
                <span>${escapeHtml(p.label)}</span>
                <span class="stage-pill-count">${counts[p.key] || 0}</span>
            </button>
        `;
    }).join('');

    bar.querySelectorAll('[data-stage-pill]').forEach(btn => {
        btn.addEventListener('click', () => {
            adminState.stageFilter = btn.getAttribute('data-stage-pill');
            const selectEl = document.getElementById('order-stage-filter');
            if (selectEl) selectEl.value = adminState.stageFilter;
            renderStageSummaryBar();
            renderOrders();
        });
    });
}

function getFilteredOrders() {
    return adminState.orders.filter(o => {
        const stage = getOrderStage(o);
        if (adminState.stageFilter !== 'ALL' && stage !== adminState.stageFilter) {
            return false;
        }
        if (!adminState.searchQuery) return true;

        const folio = getOrderFolio(o).toLowerCase();
        const name = String(o.customer_name || o.user?.name || '').toLowerCase();
        const email = String(o.customer_email || o.user?.email || '').toLowerCase();
        const rfc = String(o.billing?.rfc || '').toLowerCase();
        const razon = String(o.billing?.razonSocial || '').toLowerCase();

        return (
            folio.includes(adminState.searchQuery) ||
            name.includes(adminState.searchQuery) ||
            email.includes(adminState.searchQuery) ||
            rfc.includes(adminState.searchQuery) ||
            razon.includes(adminState.searchQuery)
        );
    });
}

function formatPaymentBadge(order) {
    const methodMap = {
        mercadopago: 'Mercado Pago',
        card: 'Tarjeta',
        transfer: 'SPEI',
        paypal: 'PayPal',
        branch: 'Sucursal'
    };
    const method = order.payment_method || order.payment?.method || 'branch';
    const rawStatus = String(order.payment_status || order.payment?.status || 'pending').trim();
    const isPaid = isPaidStatus(order);
    const badgeClass = isPaid ? 'badge-ok' : 'badge-warn';
    const displayLabel = isPaid ? 'PAGADO' : rawStatus;

    return `
        <div><strong>${escapeHtml(methodMap[method] || method)}</strong></div>
        <span class="${badgeClass}">${escapeHtml(displayLabel)}</span>
    `;
}

function renderOrders() {
    const tbody = document.getElementById('orders-tbody');
    if (!tbody) return;

    const filtered = getFilteredOrders();
    if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="7">No se encontraron pedidos para los criterios seleccionados.</td></tr>';
        return;
    }

    tbody.innerHTML = filtered.map(o => {
        const folio = getOrderFolio(o);
        const currentStage = getOrderStage(o);
        const items = Array.isArray(o.items) && o.items.length > 0
            ? o.items
            : (o.order ? [o.order] : []);
        const firstItem = items[0] || {};
        const extraItemsCount = Math.max(0, items.length - 1);
        const totalUnits = items.reduce((acc, it) => acc + (Number(it.quantity) || 1), 0);

        const optionsHtml = STAGES.map(s =>
            `<option value="${escapeHtml(s)}" ${s === currentStage ? 'selected' : ''}>${escapeHtml(s)}</option>`
        ).join('');

        const rfcHtml = o.billing?.rfc
            ? `<span class="badge-rfc" title="${escapeHtml(o.billing.razonSocial || '')}">RFC: ${escapeHtml(o.billing.rfc)}</span>`
            : '<span class="sub-meta">Sin factura fiscal</span>';

        const imgUrl = firstItem.embroideryImageUrl || o.order?.embroideryImageUrl;
        const designLink = imgUrl
            ? `<a href="${escapeHtml(imgUrl)}" target="_blank" class="sub-meta">Ver arte PNG ↗</a>`
            : '';

        return `
            <tr>
                <td>
                    <strong>${escapeHtml(folio)}</strong>
                    <span class="sub-meta">${escapeHtml(formatDateTime(o.created_at || o.createdAt))}</span>
                </td>
                <td>
                    <strong>${escapeHtml(o.customer_name || o.user?.name || 'Cliente')}</strong>
                    <span class="sub-meta">${escapeHtml(o.customer_email || o.user?.email || '')}</span>
                    ${rfcHtml}
                </td>
                <td>
                    <strong>${escapeHtml(firstItem.garmentName || 'Prenda')}</strong>
                    ${extraItemsCount > 0 ? `<span class="badge-rfc">+${extraItemsCount} más</span>` : ''}
                    <span class="sub-meta">${escapeHtml(firstItem.techniqueName || 'Bordado')} · ${totalUnits} pza(s)</span>
                    ${designLink}
                </td>
                <td>${formatPaymentBadge(o)}</td>
                <td>
                    <strong>${escapeHtml(formatCurrency(getOrderTotal(o)))}</strong>
                    ${Number(o.discount || o.pricing?.discount) > 0
                        ? `<span class="sub-meta">Desc: -${escapeHtml(formatCurrency(o.discount || o.pricing?.discount))}</span>`
                        : ''}
                </td>
                <td>
                    <select class="stage-select" data-order-folio="${escapeHtml(folio)}" aria-label="Cambiar etapa de producción">
                        ${optionsHtml}
                    </select>
                </td>
                <td>
                    <button type="button" class="btn-outline" data-inspect-folio="${escapeHtml(folio)}">
                        Ver Detalle
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.stage-select').forEach(selectEl => {
        selectEl.addEventListener('change', (e) => {
            const folio = selectEl.getAttribute('data-order-folio');
            updateOrderStatus(folio, e.target.value);
        });
    });

    tbody.querySelectorAll('[data-inspect-folio]').forEach(btn => {
        btn.addEventListener('click', () => {
            openOrderDetailModal(btn.getAttribute('data-inspect-folio'));
        });
    });
}

async function updateOrderStatus(folio, status) {
    if (!STAGES.includes(status)) return;

    try {
        const res = await apiFetch(`/api/orders/${encodeURIComponent(folio)}/status`, {
            method: 'PATCH',
            body: JSON.stringify({ status, production_stage: status })
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok || !data.success) {
            const detailMsg = data.error || data.details || `Error HTTP ${res.status} al actualizar la etapa.`;
            console.error('[PATCH /api/orders/:id/status Error]:', {
                folio,
                requestedStage: status,
                httpStatus: res.status,
                response: data
            });
            // Revertir visualmente el selector a la etapa real almacenada
            renderOrders();
            showToast(`Error al actualizar etapa: ${detailMsg}`, 5500);
            return;
        }

        // Actualizar estado en memoria inmediatamente para reflejar pago PAGADO, tabla, KPI VENTAS TOTALES y reportes
        const idx = adminState.orders.findIndex(o => getOrderFolio(o) === folio);
        if (idx !== -1) {
            const returnedOrder = data.order || {};
            const nextPaymentStatus = returnedOrder.payment_status
                || (stripAccents(status).toLowerCase() !== 'cotizacion' ? 'PAGADO' : adminState.orders[idx].payment_status);
            adminState.orders[idx] = {
                ...adminState.orders[idx],
                ...returnedOrder,
                status,
                production_stage: status,
                payment_status: nextPaymentStatus,
                payment: {
                    ...(adminState.orders[idx].payment || {}),
                    ...(returnedOrder.payment || {}),
                    status: nextPaymentStatus
                }
            };
        }

        // Refrescar de inmediato en pantalla y sincronizar KPIs + Reporte de Ventas con Supabase
        adminState.dashboard = null;
        renderKPIs();
        renderStageSummaryBar();
        renderOrders();
        fetchDashboardMetrics();
        fetchAndRenderSalesReport();

        if (adminState.activeModalFolio === folio) {
            openOrderDetailModal(folio);
        }

        const mailSuffix = data.emailNotification && data.emailNotification.sent
            ? ' · Notificación enviada por correo'
            : '';
        showToast(`Pedido ${folio} actualizado a "${status}"${mailSuffix}`);
    } catch (err) {
        console.error('[PATCH /api/orders/:id/status Network Error]:', err);
        renderOrders();
        showToast(`Error de red al actualizar la etapa: ${err.message || 'Sin conexión'}`, 5000);
    }
}

// ============================================================================
// 3. MODAL DE INSPECCIÓN DE DETALLE COMPLETO DEL PEDIDO
// ============================================================================
function setupModalEvents() {
    const closeBtn = document.getElementById('btn-close-modal');
    const modalBackdrop = document.getElementById('order-detail-modal');

    if (closeBtn) {
        closeBtn.addEventListener('click', closeOrderModal);
    }
    if (modalBackdrop) {
        modalBackdrop.addEventListener('click', (e) => {
            if (e.target === modalBackdrop) closeOrderModal();
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && adminState.activeModalFolio) {
            closeOrderModal();
        }
    });
}

function openOrderDetailModal(folio) {
    const order = adminState.orders.find(o => getOrderFolio(o) === folio);
    if (!order) return;

    adminState.activeModalFolio = folio;
    const modal = document.getElementById('order-detail-modal');
    const titleEl = document.getElementById('modal-order-title');
    const bodyEl = document.getElementById('modal-order-body');

    const currentStage = getOrderStage(order);
    const items = Array.isArray(order.items) && order.items.length > 0
        ? order.items
        : (order.order ? [order.order] : []);
    const billing = order.billing;
    const payment = order.payment || {};

    const subtotal = Number(order.subtotal ?? order.pricing?.subtotal ?? getOrderTotal(order));
    const discount = Number(order.discount ?? order.pricing?.discount ?? 0);
    const tax = Number(order.tax ?? order.pricing?.tax ?? 0);
    const total = getOrderTotal(order);
    const couponCode = order.coupon_code || order.pricing?.coupon?.code || null;

    titleEl.textContent = `Pedido ${folio}`;

    const stageOptions = STAGES.map(s =>
        `<option value="${escapeHtml(s)}" ${s === currentStage ? 'selected' : ''}>${escapeHtml(s)}</option>`
    ).join('');

    const billingHtml = billing
        ? `
            <p><strong>Razón Social:</strong> ${escapeHtml(billing.razonSocial || '—')}</p>
            <p><strong>RFC:</strong> ${escapeHtml(billing.rfc || '—')}</p>
            <p><strong>Correo Fiscal:</strong> ${escapeHtml(billing.billingEmail || '—')}</p>
            <p><strong>Dirección Fiscal:</strong> ${escapeHtml(billing.fiscalAddress || '—')}</p>
            <p><strong>C.P.:</strong> ${escapeHtml(billing.postalCode || '—')}</p>
        `
        : '<p>El cliente no solicitó factura fiscal para este pedido.</p>';

    const itemsRowsHtml = items.map((item, index) => {
        const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
        const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
        const lineTotal = Number(item.lineTotal ?? unitPrice * qty);
        const colorHex = item.fabricColor || '#181818';
        const colorName = item.fabricColorName || colorHex;
        const imgLink = item.embroideryImageUrl
            ? `<a href="${escapeHtml(item.embroideryImageUrl)}" target="_blank">Abrir PNG ↗</a>`
            : 'Sin vista previa';

        return `
            <tr>
                <td>${index + 1}</td>
                <td>
                    <strong>${escapeHtml(item.garmentName || 'Prenda')}</strong>
                    <span class="sub-meta">Tipo: ${escapeHtml(item.garmentType || 'custom')}</span>
                </td>
                <td>
                    ${escapeHtml(item.techniqueName || 'Bordado 3D')}
                    <span class="sub-meta">Puntadas: ${Number(item.stitchCount || 0).toLocaleString()} · Densidad: ${escapeHtml(item.stitchDensity || 3)}</span>
                </td>
                <td>
                    <span class="color-dot" style="background:${escapeHtml(colorHex)};"></span>
                    ${escapeHtml(colorName)}
                </td>
                <td>${qty}</td>
                <td>${escapeHtml(formatCurrency(unitPrice))}</td>
                <td><strong>${escapeHtml(formatCurrency(lineTotal))}</strong></td>
                <td>${imgLink}</td>
            </tr>
        `;
    }).join('');

    bodyEl.innerHTML = `
        <div class="detail-grid">
            <div class="detail-box">
                <h4>Cliente y Contacto</h4>
                <p><strong>Nombre:</strong> ${escapeHtml(order.customer_name || order.user?.name || '—')}</p>
                <p><strong>Correo:</strong> ${escapeHtml(order.customer_email || order.user?.email || '—')}</p>
                <p><strong>Fecha:</strong> ${escapeHtml(formatDateTime(order.created_at || order.createdAt))}</p>
            </div>

            <div class="detail-box">
                <h4>Datos de Facturación</h4>
                ${billingHtml}
            </div>

            <div class="detail-box">
                <h4>Pago y Etapa de Taller</h4>
                <p><strong>Método:</strong> ${escapeHtml(payment.methodLabel || order.payment_method || '—')}</p>
                <p><strong>Estado Pago:</strong> <span class="${isPaidStatus(order) ? 'badge-ok' : 'badge-warn'}">${escapeHtml(isPaidStatus(order) ? 'PAGADO' : (order.payment_status || payment.status || 'PENDIENTE'))}</span></p>
                <p><strong>Referencia:</strong> ${escapeHtml(payment.reference || `REF-${folio}`)}</p>
                <div style="margin-top:0.65rem;">
                    <label for="modal-stage-select" style="font-size:0.74rem;font-weight:700;display:block;margin-bottom:0.3rem;">ETAPA DE PRODUCCIÓN:</label>
                    <select id="modal-stage-select" class="stage-select" style="width:100%;">
                        ${stageOptions}
                    </select>
                </div>
            </div>
        </div>

        <h4 class="detail-items-title">Artículos del Pedido (${items.length})</h4>
        <div class="table-wrap">
            <table>
                <thead>
                    <tr>
                        <th>#</th>
                        <th>Prenda</th>
                        <th>Técnica / Especificación</th>
                        <th>Color</th>
                        <th>Cant.</th>
                        <th>P. Unitario</th>
                        <th>Importe</th>
                        <th>Diseño</th>
                    </tr>
                </thead>
                <tbody>
                    ${itemsRowsHtml}
                </tbody>
            </table>
        </div>

        <div class="financial-summary">
            <div>Subtotal: <strong>${escapeHtml(formatCurrency(subtotal))}</strong></div>
            <div>Descuento ${couponCode ? `(${escapeHtml(couponCode)})` : ''}: <strong>-${escapeHtml(formatCurrency(discount))}</strong></div>
            <div>IVA (16%): <strong>${escapeHtml(formatCurrency(tax))}</strong></div>
            <div class="grand-total">Total: ${escapeHtml(formatCurrency(total))}</div>
        </div>
    `;

    const modalStageSelect = document.getElementById('modal-stage-select');
    if (modalStageSelect) {
        modalStageSelect.addEventListener('change', (e) => {
            updateOrderStatus(folio, e.target.value);
        });
    }

    modal.hidden = false;
    modal.classList.remove('is-hidden');
}

function closeOrderModal() {
    adminState.activeModalFolio = null;
    const modal = document.getElementById('order-detail-modal');
    if (modal) {
        modal.classList.add('is-hidden');
        modal.hidden = true;
    }
}

// ============================================================================
// 4. MÓDULOS COMPLEMENTARIOS DEL PANEL (CATÁLOGO, INVENTARIO, CUPONES, REPORTES)
// ============================================================================
function renderProducts(products) {
    const tbody = document.getElementById('products-tbody');
    if (!tbody) return;
    if (!products.length) {
        tbody.innerHTML = '<tr><td colspan="7">No hay productos registrados.</td></tr>';
        return;
    }

    const canManage = adminState.user && isAdminRole(adminState.user.role);

    tbody.innerHTML = products.map(p => {
        const stock = Number(p.stock ?? 0);
        const minStock = Number(p.min_stock ?? p.minStock ?? 5);
        const isLow = stock <= minStock;
        const isActive = p.is_active !== false;
        const thumbHtml = p.image_url
            ? `<img src="${escapeHtml(p.image_url)}" alt="${escapeHtml(p.name)}" class="prod-mini-thumb">`
            : '';

        return `
            <tr>
                <td>${escapeHtml(p.id)}</td>
                <td>
                    <div style="display:flex;align-items:center;">
                        ${thumbHtml}
                        <div>
                            <strong>${escapeHtml(p.name)}</strong>
                            <span class="sub-meta">${escapeHtml(p.description || '')}</span>
                        </div>
                    </div>
                </td>
                <td>${escapeHtml(p.category)}</td>
                <td><strong>$${Number(p.price).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MXN</strong></td>
                <td>
                    <strong>${stock}</strong> / mín. ${minStock}
                    ${isLow ? '<br><span class="badge-low">Stock Bajo</span>' : ''}
                </td>
                <td>
                    <span class="${isActive ? 'badge-ok' : 'badge-warn'}">${isActive ? 'Activo' : 'Inactivo'}</span>
                </td>
                <td>
                    ${canManage ? `
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                            <button type="button" class="btn-outline" data-edit-prod="${escapeHtml(p.id)}">Editar</button>
                            <button type="button" class="btn-danger" data-del-prod="${escapeHtml(p.id)}" data-del-name="${escapeHtml(p.name)}">Eliminar</button>
                        </div>
                    ` : '<span class="sub-meta">Solo lectura</span>'}
                </td>
            </tr>
        `;
    }).join('');

    if (canManage) {
        tbody.querySelectorAll('[data-edit-prod]').forEach(btn => {
            btn.addEventListener('click', () => {
                startEditProduct(btn.getAttribute('data-edit-prod'));
            });
        });

        tbody.querySelectorAll('[data-del-prod]').forEach(btn => {
            btn.addEventListener('click', () => {
                deleteProduct(btn.getAttribute('data-del-prod'), btn.getAttribute('data-del-name'));
            });
        });
    }
}

function startEditProduct(id) {
    const product = adminState.products.find(p => String(p.id) === String(id));
    if (!product) return;

    adminState.editingProductId = id;
    document.getElementById('prod-name').value = product.name || '';
    document.getElementById('prod-category').value = product.category || 'Impresión digital';
    document.getElementById('prod-price').value = product.price ?? '';
    document.getElementById('prod-desc').value = product.description || '';
    const stockInput = document.getElementById('prod-stock');
    if (stockInput) stockInput.value = product.stock ?? 0;
    const minStockInput = document.getElementById('prod-min-stock');
    if (minStockInput) minStockInput.value = product.min_stock ?? product.minStock ?? 5;
    const imageInput = document.getElementById('prod-image-url');
    if (imageInput) imageInput.value = product.image_url || '';
    const activeInput = document.getElementById('prod-active');
    if (activeInput) activeInput.checked = product.is_active !== false;
    const modelSelect = document.getElementById('prod-model3d');
    if (modelSelect) modelSelect.value = product.model3d || 'none';

    const form = document.getElementById('product-form');
    const submitBtn = form?.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.textContent = 'Guardar Cambios';

    if (form && !document.getElementById('btn-cancel-edit-prod')) {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.id = 'btn-cancel-edit-prod';
        cancelBtn.className = 'btn-outline';
        cancelBtn.textContent = 'Cancelar';
        cancelBtn.addEventListener('click', cancelEditProduct);
        submitBtn.insertAdjacentElement('afterend', cancelBtn);
    }

    form?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    showToast(`Editando ${product.name}`);
}

function cancelEditProduct() {
    adminState.editingProductId = null;
    const form = document.getElementById('product-form');
    if (form) {
        form.reset();
        const activeInput = document.getElementById('prod-active');
        if (activeInput) activeInput.checked = true;
        const submitBtn = form.querySelector('button[type="submit"]');
        if (submitBtn) submitBtn.textContent = '+ Agregar Producto';
    }
    const cancelBtn = document.getElementById('btn-cancel-edit-prod');
    if (cancelBtn) cancelBtn.remove();
}

async function deleteProduct(id, name) {
    const confirmed = confirm(`¿Eliminar o desactivar "${name}"?`);
    if (!confirmed) return;

    if (adminState.editingProductId === id) cancelEditProduct();
    const res = await apiFetch(`/api/admin/products/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        showToast(data.error || `Error ${res.status} al eliminar producto.`, 4500);
        return;
    }
    await loadAllDashboardData();
    showToast(data.message || `Producto "${name}" eliminado.`);
}

function renderInventory(materials = [], products = [], lowStockAlerts = []) {
    const roleKey = normalizeRoleKey(adminState.user?.role);
    const canEditStock = roleKey === 'administrador' || roleKey === 'produccion';

    // Banner de alertas de stock bajo
    const banner = document.getElementById('inventory-low-stock-banner');
    if (banner) {
        if (Array.isArray(lowStockAlerts) && lowStockAlerts.length > 0) {
            const itemsSummary = lowStockAlerts
                .map(a => `<strong>${escapeHtml(a.name)}</strong> (${a.stock}/${a.min_stock} ${escapeHtml(a.unit || 'pzas')})`)
                .join(' · ');
            banner.innerHTML = `<strong>⚠ Alerta de Stock Bajo (${lowStockAlerts.length}):</strong> ${itemsSummary}`;
            banner.hidden = false;
            banner.classList.remove('is-hidden');
        } else {
            banner.innerHTML = '';
            banner.hidden = true;
            banner.classList.add('is-hidden');
        }
    }

    // 1. Tabla de Stock de Productos Base
    const prodTbody = document.getElementById('inventory-products-tbody');
    if (prodTbody) {
        if (!products.length) {
            prodTbody.innerHTML = '<tr><td colspan="7">No hay productos registrados en catálogo.</td></tr>';
        } else {
            prodTbody.innerHTML = products.map(p => {
                const stock = Number(p.stock ?? 0);
                const minStock = Number(p.min_stock ?? p.minStock ?? 5);
                const low = stock <= minStock;
                return `
                    <tr>
                        <td>${escapeHtml(p.id)}</td>
                        <td><strong>${escapeHtml(p.name)}</strong></td>
                        <td>${escapeHtml(p.category)}</td>
                        <td><strong>${stock}</strong> pzas</td>
                        <td>${minStock} pzas</td>
                        <td><span class="${low ? 'badge-low' : 'badge-ok'}">${low ? 'Stock Bajo' : 'Disponible'}</span></td>
                        <td>
                            ${canEditStock ? `
                                <div class="stock-controls">
                                    <button type="button" class="btn-step" data-prod-delta="-1" data-prod-id="${escapeHtml(p.id)}" title="Restar 1">−</button>
                                    <button type="button" class="btn-step" data-prod-delta="1" data-prod-id="${escapeHtml(p.id)}" title="Sumar 1">+</button>
                                    <input type="number" id="prod-stk-${escapeHtml(p.id)}" value="${stock}" min="0" style="width:68px; padding:4px;">
                                    <button type="button" class="btn-small" data-save-prod-stock="${escapeHtml(p.id)}">Guardar</button>
                                </div>
                            ` : '<span class="sub-meta">Solo lectura</span>'}
                        </td>
                    </tr>
                `;
            }).join('');

            if (canEditStock) {
                prodTbody.querySelectorAll('[data-prod-delta]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        adjustProductStock(btn.getAttribute('data-prod-id'), {
                            delta: Number(btn.getAttribute('data-prod-delta'))
                        });
                    });
                });
                prodTbody.querySelectorAll('[data-save-prod-stock]').forEach(btn => {
                    btn.addEventListener('click', () => {
                        const id = btn.getAttribute('data-save-prod-stock');
                        const input = document.getElementById(`prod-stk-${id}`);
                        if (input) adjustProductStock(id, { stock: Number(input.value) });
                    });
                });
            }
        }
    }

    // 2. Tabla de Materiales e Insumos Internos
    const tbody = document.getElementById('inventory-tbody');
    if (!tbody) return;
    if (!materials.length) {
        tbody.innerHTML = '<tr><td colspan="7">No hay materiales registrados en inventario.</td></tr>';
        return;
    }

    tbody.innerHTML = materials.map(item => {
        const stock = Number(item.stock ?? 0);
        const minStock = Number(item.min_stock ?? item.minStock ?? 5);
        const low = stock <= minStock;
        const unit = item.unit || 'pzas';
        return `
            <tr>
                <td>${escapeHtml(item.id)}</td>
                <td><strong>${escapeHtml(item.name || item.item)}</strong></td>
                <td>${escapeHtml(item.category || 'Insumos')}</td>
                <td><strong>${stock}</strong> ${escapeHtml(unit)}</td>
                <td>${minStock} ${escapeHtml(unit)}</td>
                <td><span class="${low ? 'badge-low' : 'badge-ok'}">${low ? 'Stock Bajo' : 'Disponible'}</span></td>
                <td>
                    ${canEditStock ? `
                        <div class="stock-controls">
                            <button type="button" class="btn-step" data-mat-delta="-1" data-mat-id="${escapeHtml(item.id)}" title="Restar 1">−</button>
                            <button type="button" class="btn-step" data-mat-delta="1" data-mat-id="${escapeHtml(item.id)}" title="Sumar 1">+</button>
                            <input type="number" id="stk-${escapeHtml(item.id)}" value="${stock}" min="0" style="width:68px; padding:4px;">
                            <button type="button" class="btn-small" data-save-stock="${escapeHtml(item.id)}">Guardar</button>
                            <button type="button" class="btn-danger" data-del-mat="${escapeHtml(item.id)}" data-del-mat-name="${escapeHtml(item.name || item.item)}">✕</button>
                        </div>
                    ` : '<span class="sub-meta">Solo lectura</span>'}
                </td>
            </tr>
        `;
    }).join('');

    if (canEditStock) {
        tbody.querySelectorAll('[data-mat-delta]').forEach(btn => {
            btn.addEventListener('click', () => {
                adjustMaterialStock(btn.getAttribute('data-mat-id'), {
                    delta: Number(btn.getAttribute('data-mat-delta'))
                });
            });
        });

        tbody.querySelectorAll('[data-save-stock]').forEach(btn => {
            btn.addEventListener('click', () => {
                const id = btn.getAttribute('data-save-stock');
                const inputEl = document.getElementById(`stk-${id}`);
                if (inputEl) adjustMaterialStock(id, { stock: Number(inputEl.value) });
            });
        });

        tbody.querySelectorAll('[data-del-mat]').forEach(btn => {
            btn.addEventListener('click', () => {
                deleteMaterial(btn.getAttribute('data-del-mat'), btn.getAttribute('data-del-mat-name'));
            });
        });
    }
}

function recomputeLocalLowStockAlerts() {
    const prodAlerts = (adminState.inventoryProducts || [])
        .filter(p => p.is_active !== false && Number(p.stock) <= Number(p.min_stock ?? p.minStock ?? 5))
        .map(p => ({
            type: 'product',
            id: p.id,
            name: p.name,
            category: p.category,
            stock: Number(p.stock),
            min_stock: Number(p.min_stock ?? p.minStock ?? 5),
            unit: 'pzas'
        }));
    const matAlerts = (adminState.inventory || [])
        .filter(m => Number(m.stock) <= Number(m.min_stock ?? m.minStock ?? 5))
        .map(m => ({
            type: 'material',
            id: m.id,
            name: m.name || m.item,
            category: m.category,
            stock: Number(m.stock),
            min_stock: Number(m.min_stock ?? m.minStock ?? 5),
            unit: m.unit || 'pzas'
        }));
    adminState.lowStockAlerts = [...prodAlerts, ...matAlerts];
}

async function adjustProductStock(id, payload) {
    if (payload.stock !== undefined && (!Number.isFinite(Number(payload.stock)) || Number(payload.stock) < 0)) {
        showToast('Ingresa un número de stock válido (0 o mayor).', 4000);
        return;
    }
    try {
        const res = await apiFetch(`/api/admin/inventory/products/${encodeURIComponent(id)}/stock`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.product) {
            console.error('[PATCH /api/admin/inventory/products/:id/stock Error]:', res.status, data);
            showToast(data.error || `Error HTTP ${res.status} al guardar stock en Supabase.`, 5000);
            renderInventory(adminState.inventory, adminState.inventoryProducts, adminState.lowStockAlerts);
            return;
        }

        // Actualizar la fila en memoria con el registro real devuelto por Supabase (RETURNING *)
        const pIdx = (adminState.inventoryProducts || []).findIndex(p => String(p.id) === String(data.product.id));
        if (pIdx !== -1) adminState.inventoryProducts[pIdx] = data.product;
        const catIdx = (adminState.products || []).findIndex(p => String(p.id) === String(data.product.id));
        if (catIdx !== -1) adminState.products[catIdx] = data.product;

        recomputeLocalLowStockAlerts();
        adminState.dashboard = null;
        renderKPIs();
        renderProducts(adminState.products);
        renderInventory(adminState.inventory, adminState.inventoryProducts, adminState.lowStockAlerts);
        fetchDashboardMetrics();
        showToast(`Stock guardado en Supabase — ${data.product.name}: ${data.product.stock} pzas.`);
    } catch (err) {
        console.error('[adjustProductStock Network Error]:', err);
        showToast('Error de conexión al actualizar stock de producto.', 4500);
    }
}

async function adjustMaterialStock(id, payload) {
    if (payload.stock !== undefined && (!Number.isFinite(Number(payload.stock)) || Number(payload.stock) < 0)) {
        showToast('Ingresa un número de stock válido (0 o mayor).', 4000);
        return;
    }
    try {
        const res = await apiFetch(`/api/admin/inventory/materials/${encodeURIComponent(id)}/stock`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success || !data.material) {
            console.error('[PATCH /api/admin/inventory/materials/:id/stock Error]:', res.status, data);
            showToast(data.error || `Error HTTP ${res.status} al guardar stock en Supabase.`, 5000);
            renderInventory(adminState.inventory, adminState.inventoryProducts, adminState.lowStockAlerts);
            return;
        }

        // Actualizar la fila en memoria con el registro real devuelto por Supabase (RETURNING *)
        const mIdx = (adminState.inventory || []).findIndex(m => String(m.id) === String(data.material.id));
        if (mIdx !== -1) adminState.inventory[mIdx] = data.material;

        recomputeLocalLowStockAlerts();
        adminState.dashboard = null;
        renderKPIs();
        renderInventory(adminState.inventory, adminState.inventoryProducts, adminState.lowStockAlerts);
        fetchDashboardMetrics();
        showToast(`Stock guardado en Supabase — ${data.material.name}: ${data.material.stock} ${data.material.unit || ''}.`);
    } catch (err) {
        console.error('[adjustMaterialStock Network Error]:', err);
        showToast('Error de conexión al actualizar stock de material.', 4500);
    }
}

async function deleteMaterial(id, name) {
    if (!confirm(`¿Eliminar el material "${name}" del inventario?`)) return;
    try {
        const res = await apiFetch(`/api/admin/inventory/materials/${encodeURIComponent(id)}`, {
            method: 'DELETE'
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            showToast(data.error || 'No se pudo eliminar el material.', 4500);
            return;
        }
        await loadAllDashboardData();
        showToast(`Material "${name}" eliminado.`);
    } catch (_) {
        showToast('Error de conexión al eliminar el material.');
    }
}

function renderCoupons(coupons) {
    const tbody = document.getElementById('coupons-tbody');
    if (!tbody) return;
    if (!coupons.length) {
        tbody.innerHTML = '<tr><td colspan="4">No hay cupones activos.</td></tr>';
        return;
    }

    tbody.innerHTML = coupons.map(c => `
        <tr>
            <td><strong>${escapeHtml(c.code)}</strong></td>
            <td>${escapeHtml(c.discountPercent ?? c.value)}%</td>
            <td>${escapeHtml(c.description || '')}</td>
            <td><button class="btn-danger" data-del-coupon="${escapeHtml(c.code)}">Eliminar</button></td>
        </tr>
    `).join('');

    tbody.querySelectorAll('[data-del-coupon]').forEach(btn => {
        btn.addEventListener('click', () => {
            deleteCoupon(btn.getAttribute('data-del-coupon'));
        });
    });
}

async function deleteCoupon(code) {
    await apiFetch(`/api/coupons/${encodeURIComponent(code)}`, { method: 'DELETE' });
    loadAllDashboardData();
}

function getQuoteDownloadFileName(quote) {
    const folio = String(quote.quoteId || quote.quote_id || 'cotizacion').replace(/[^a-zA-Z0-9_-]/g, '');
    const rawName = String(quote.logo_name || quote.logoName || '').trim();
    if (rawName && /\.[a-z0-9]{2,5}$/i.test(rawName)) {
        return `${folio}-${rawName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    }
    const url = String(quote.logo_url || quote.logoUrl || '');
    const mimeMatch = url.match(/^data:image\/([a-z0-9+]+);/i);
    let ext = 'png';
    if (mimeMatch) {
        ext = mimeMatch[1].toLowerCase().includes('svg') ? 'svg' : (mimeMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : mimeMatch[1].toLowerCase());
    } else if (/\.(jpe?g|png|webp|svg)(?:$|\?)/i.test(url)) {
        ext = url.match(/\.(jpe?g|png|webp|svg)(?:$|\?)/i)[1].toLowerCase();
    }
    return `${folio}-referencia.${ext}`;
}

function openQuoteLogoModal(quote) {
    const modal = document.getElementById('quote-logo-modal');
    const titleEl = document.getElementById('quote-lightbox-title');
    const imgEl = document.getElementById('quote-lightbox-img');
    const metaEl = document.getElementById('quote-lightbox-meta');
    const dlLink = document.getElementById('quote-lightbox-download');
    const logoUrl = quote.logo_url || quote.logoUrl;
    if (!modal || !logoUrl) return;

    const fileName = getQuoteDownloadFileName(quote);
    if (titleEl) titleEl.textContent = `${quote.quoteId || quote.quote_id || 'Cotización'} — ${quote.name || 'Cliente'}`;
    if (imgEl) imgEl.src = logoUrl;
    if (metaEl) {
        metaEl.textContent = `${quote.logo_name || quote.logoName || fileName} • ${quote.category || ''} (${quote.quantity || 1} pzas)`;
    }
    if (dlLink) {
        dlLink.href = logoUrl;
        dlLink.setAttribute('download', fileName);
        dlLink.target = /^https?:\/\//i.test(logoUrl) ? '_blank' : '_self';
        dlLink.rel = 'noopener noreferrer';
    }

    modal.hidden = false;
    modal.classList.remove('is-hidden');
}

function closeQuoteLogoModal() {
    const modal = document.getElementById('quote-logo-modal');
    const imgEl = document.getElementById('quote-lightbox-img');
    if (modal) {
        modal.classList.add('is-hidden');
        modal.hidden = true;
    }
    if (imgEl) imgEl.removeAttribute('src');
}

function bindQuoteLogoModalEvents() {
    if (bindQuoteLogoModalEvents._bound) return;
    bindQuoteLogoModalEvents._bound = true;
    const modal = document.getElementById('quote-logo-modal');
    const closeBtn = document.getElementById('btn-close-quote-modal');
    if (closeBtn) closeBtn.addEventListener('click', closeQuoteLogoModal);
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeQuoteLogoModal();
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal && !modal.classList.contains('is-hidden')) {
            closeQuoteLogoModal();
        }
    });
}

function renderSalesReportTables(report) {
    if (!report) return;

    const revEl = document.getElementById('report-accumulated-revenue');
    if (revEl) revEl.textContent = formatCurrency(report.accumulatedRevenue || 0);
    const paidEl = document.getElementById('report-paid-orders-count');
    if (paidEl) paidEl.textContent = Number(report.paidOrdersCount) || 0;
    const pendCountEl = document.getElementById('report-pending-orders-count');
    if (pendCountEl) pendCountEl.textContent = Number(report.pendingOrders?.count) || 0;

    // 1. Ventas por Período
    const periodTbody = document.getElementById('report-sales-period-tbody');
    if (periodTbody) {
        const rows = Array.isArray(report.salesByPeriod) ? report.salesByPeriod : [];
        periodTbody.innerHTML = rows.length
            ? rows.map(r => `
                <tr>
                    <td><strong>${escapeHtml(r.period)}</strong></td>
                    <td>${escapeHtml(r.month)}</td>
                    <td>${Number(r.ordersCount) || 0}</td>
                    <td><strong>${escapeHtml(formatCurrency(r.revenue))}</strong></td>
                </tr>
            `).join('')
            : '<tr><td colspan="4">Sin ventas pagadas en el período seleccionado.</td></tr>';
    }

    // 2. Productos Más Vendidos
    const topProdTbody = document.getElementById('report-top-products-tbody');
    if (topProdTbody) {
        const prods = Array.isArray(report.topProducts) ? report.topProducts : [];
        topProdTbody.innerHTML = prods.length
            ? prods.map(p => `
                <tr>
                    <td><strong>${escapeHtml(p.name)}</strong></td>
                    <td>${Number(p.quantity) || 0} u.</td>
                    <td><strong>${escapeHtml(formatCurrency(p.revenue))}</strong></td>
                </tr>
            `).join('')
            : '<tr><td colspan="3">Sin productos vendidos en el período.</td></tr>';
    }

    // 3. Clientes Frecuentes
    const clientsTbody = document.getElementById('report-top-clients-tbody');
    if (clientsTbody) {
        const clients = Array.isArray(report.frequentClients) ? report.frequentClients : [];
        clientsTbody.innerHTML = clients.length
            ? clients.map(c => `
                <tr>
                    <td>
                        <strong>${escapeHtml(c.name)}</strong>
                        <span class="sub-meta">${escapeHtml(c.email)}</span>
                    </td>
                    <td>${Number(c.ordersCount) || 0} pedido(s)</td>
                    <td><strong>${escapeHtml(formatCurrency(c.totalSpent))}</strong></td>
                </tr>
            `).join('')
            : '<tr><td colspan="3">Sin clientes frecuentes registrados en el período.</td></tr>';
    }

    // 4. Pedidos Pendientes (Pago o Entrega)
    const pendingTbody = document.getElementById('report-pending-orders-tbody');
    if (pendingTbody) {
        const pendingOrders = Array.isArray(report.pendingOrders?.orders) ? report.pendingOrders.orders : [];
        pendingTbody.innerHTML = pendingOrders.length
            ? pendingOrders.map(o => `
                <tr>
                    <td>
                        <strong>${escapeHtml(o.folio)}</strong>
                        <span class="sub-meta">${escapeHtml(formatDateTime(o.createdAt))}</span>
                    </td>
                    <td>
                        <strong>${escapeHtml(o.customerName)}</strong>
                        <span class="sub-meta">${escapeHtml(o.customerEmail)}</span>
                    </td>
                    <td>${escapeHtml(o.status)}</td>
                    <td><span class="${o.isPaid ? 'badge-ok' : 'badge-warn'}">${escapeHtml(o.isPaid ? 'PAGADO' : o.paymentStatus)}</span></td>
                    <td><strong>${escapeHtml(formatCurrency(o.total))}</strong></td>
                </tr>
            `).join('')
            : '<tr><td colspan="5">No hay pedidos pendientes en este período.</td></tr>';
    }
}

function renderReports(orders, quotes) {
    bindQuoteLogoModalEvents();
    if (adminState.salesReport) {
        renderSalesReportTables(adminState.salesReport);
    }

    const quotesListEl = document.getElementById('report-quotes-list');
    if (!quotesListEl) return;

    if (!Array.isArray(quotes) || quotes.length === 0) {
        quotesListEl.innerHTML = '<li>Sin cotizaciones especiales</li>';
        return;
    }

    quotesListEl.innerHTML = quotes.map((q, idx) => {
        const folio = q.quoteId || q.quote_id || `COT-${idx + 1}`;
        const logoUrl = q.logo_url || q.logoUrl || null;
        const logoLabel = q.logo_name || q.logoName || 'Imagen de referencia adjunta';
        const downloadName = getQuoteDownloadFileName(q);
        const qtyLabel = q.quantity ? ` • ${Number(q.quantity)} pzas` : '';
        const dateLabel = q.createdAt || q.created_at ? formatDateTime(q.createdAt || q.created_at) : '';

        const mediaBlock = logoUrl
            ? `
                <div class="quote-admin-media">
                    <img
                        src="${escapeHtml(logoUrl)}"
                        alt="Logo adjunto de ${escapeHtml(folio)}"
                        class="quote-admin-thumb"
                        data-quote-view-idx="${idx}"
                        title="Clic para ampliar"
                    >
                    <div class="quote-admin-media-info">
                        <span class="quote-admin-filename">📎 ${escapeHtml(logoLabel)}</span>
                        <div class="quote-admin-actions">
                            <button type="button" class="btn-outline" data-quote-view-idx="${idx}">Ver tamaño completo</button>
                            <a
                                href="${escapeHtml(logoUrl)}"
                                download="${escapeHtml(downloadName)}"
                                class="btn-small"
                                ${/^https?:\/\//i.test(logoUrl) ? 'target="_blank" rel="noopener noreferrer"' : ''}
                            >Descargar</a>
                        </div>
                    </div>
                </div>
            `
            : '';

        return `
            <li class="quote-admin-item">
                <div class="quote-admin-head">
                    <strong>${escapeHtml(folio)} — ${escapeHtml(q.name || 'Cliente')}</strong>
                    <span class="quote-admin-meta">${escapeHtml(dateLabel)}</span>
                </div>
                <div class="quote-admin-meta">
                    ${escapeHtml(q.email || '')}${q.category ? ` • ${escapeHtml(q.category)}` : ''}${escapeHtml(qtyLabel)}
                </div>
                <div class="quote-admin-notes">${escapeHtml(q.notes || q.details || '')}</div>
                ${mediaBlock}
            </li>
        `;
    }).join('');

    quotesListEl.querySelectorAll('[data-quote-view-idx]').forEach((el) => {
        el.addEventListener('click', () => {
            const idx = Number(el.getAttribute('data-quote-view-idx'));
            if (!Number.isNaN(idx) && quotes[idx]) {
                openQuoteLogoModal(quotes[idx]);
            }
        });
    });
}

function renderQuotesPanel(quotes) {
    bindQuoteLogoModalEvents();
    const container = document.getElementById('quotes-panel-list');
    if (!container) return;

    if (!Array.isArray(quotes) || quotes.length === 0) {
        container.innerHTML = '<div class="quotes-panel-card"><p class="sub-meta">Aún no se han recibido solicitudes de cotización especial.</p></div>';
        return;
    }

    container.innerHTML = quotes.map((q, idx) => {
        const folio = q.quoteId || q.quote_id || `COT-${idx + 1}`;
        const logoUrl = q.logo_url || q.logoUrl || null;
        const logoLabel = q.logo_name || q.logoName || 'Imagen de referencia adjunta';
        const downloadName = getQuoteDownloadFileName(q);
        const dateLabel = q.createdAt || q.created_at ? formatDateTime(q.createdAt || q.created_at) : '';

        const mediaHtml = logoUrl
            ? `
                <div class="quote-admin-media">
                    <img
                        src="${escapeHtml(logoUrl)}"
                        alt="Logo adjunto de ${escapeHtml(folio)}"
                        class="quote-admin-thumb"
                        data-panel-quote-idx="${idx}"
                        title="Clic para ampliar"
                    >
                    <div class="quote-admin-media-info">
                        <span class="quote-admin-filename">📎 ${escapeHtml(logoLabel)}</span>
                        <div class="quote-admin-actions">
                            <button type="button" class="btn-outline" data-panel-quote-idx="${idx}">Ver tamaño completo</button>
                            <a
                                href="${escapeHtml(logoUrl)}"
                                download="${escapeHtml(downloadName)}"
                                class="btn-small"
                                ${/^https?:\/\//i.test(logoUrl) ? 'target="_blank" rel="noopener noreferrer"' : ''}
                            >Descargar</a>
                        </div>
                    </div>
                </div>
            `
            : '<span class="sub-meta">Sin imagen adjunta</span>';

        return `
            <article class="quotes-panel-card">
                <div class="quote-admin-head">
                    <strong>${escapeHtml(folio)}</strong>
                    <span class="quote-admin-meta">${escapeHtml(dateLabel)}</span>
                </div>
                <div>
                    <strong>${escapeHtml(q.name || 'Cliente')}</strong>
                    <span class="sub-meta">${escapeHtml(q.email || '')}</span>
                </div>
                <div class="quote-admin-meta">
                    ${escapeHtml(q.category || 'Proyecto especial')} · <strong>${Number(q.quantity) || 1} pzas</strong>
                </div>
                <p class="quote-admin-notes">${escapeHtml(q.notes || q.details || '')}</p>
                ${mediaHtml}
            </article>
        `;
    }).join('');

    container.querySelectorAll('[data-panel-quote-idx]').forEach((el) => {
        el.addEventListener('click', () => {
            const idx = Number(el.getAttribute('data-panel-quote-idx'));
            if (!Number.isNaN(idx) && quotes[idx]) {
                openQuoteLogoModal(quotes[idx]);
            }
        });
    });
}

function renderUsers() {
    const tbody = document.getElementById('users-tbody');
    if (!tbody) return;

    const q = adminState.usersSearchQuery || '';
    const filtered = adminState.users.filter(u => {
        if (!q) return true;
        return (
            String(u.name || '').toLowerCase().includes(q) ||
            String(u.email || '').toLowerCase().includes(q) ||
            String(u.role || '').toLowerCase().includes(q)
        );
    });

    if (!filtered.length) {
        tbody.innerHTML = '<tr><td colspan="5">No se encontraron usuarios registrados.</td></tr>';
        return;
    }

    tbody.innerHTML = filtered.map(u => {
        const canonical = toCanonicalRole(u.role);
        const provider = u.provider || u.authProvider || 'local';
        const isCurrentUser = adminState.user && String(adminState.user.email || '').toLowerCase() === String(u.email || '').toLowerCase();
        const roleOptions = ALL_ROLES.map(r => {
            const selected = normalizeRoleKey(r) === normalizeRoleKey(canonical) ? 'selected' : '';
            return `<option value="${escapeHtml(r)}" ${selected}>${escapeHtml(r)}</option>`;
        }).join('');

        return `
            <tr>
                <td>
                    <strong>${escapeHtml(u.name || 'Usuario')}</strong>
                    ${isCurrentUser ? '<span class="badge-ok" style="margin-left:6px;">Tú</span>' : ''}
                </td>
                <td>${escapeHtml(u.email || '')}</td>
                <td><span class="badge-rfc">${escapeHtml(provider)}</span></td>
                <td><span class="sub-meta">${escapeHtml(formatDateTime(u.createdAt || u.created_at))}</span></td>
                <td>
                    <select class="stage-select user-role-select" data-user-id="${escapeHtml(u.id)}" data-prev-role="${escapeHtml(canonical)}" aria-label="Cambiar rol de usuario">
                        ${roleOptions}
                    </select>
                </td>
            </tr>
        `;
    }).join('');

    tbody.querySelectorAll('.user-role-select').forEach(selectEl => {
        selectEl.addEventListener('change', async (e) => {
            const userId = selectEl.getAttribute('data-user-id');
            const prevRole = selectEl.getAttribute('data-prev-role');
            const newRole = e.target.value;
            selectEl.disabled = true;
            const ok = await updateUserRole(userId, newRole);
            selectEl.disabled = false;
            if (ok) {
                selectEl.setAttribute('data-prev-role', newRole);
            } else {
                selectEl.value = prevRole;
            }
        });
    });
}

async function updateUserRole(userId, role) {
    try {
        const res = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
            method: 'PATCH',
            body: JSON.stringify({ role })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
            showToast(data.error || 'No se pudo actualizar el rol del usuario.');
            return false;
        }
        const idx = adminState.users.findIndex(u => String(u.id) === String(userId));
        if (idx !== -1 && data.user) {
            adminState.users[idx] = { ...adminState.users[idx], ...data.user };
        }
        showToast(data.message || `Rol actualizado a "${role}" en Supabase.`);
        return true;
    } catch (_) {
        showToast('Error de conexión al actualizar el rol.');
        return false;
    }
}

function setupForms() {
    const productForm = document.getElementById('product-form');
    const materialForm = document.getElementById('material-form');
    const couponForm = document.getElementById('coupon-form');

    if (productForm) {
        productForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            const payload = {
                name: document.getElementById('prod-name').value.trim(),
                category: document.getElementById('prod-category').value,
                price: Number(document.getElementById('prod-price').value),
                stock: Number(document.getElementById('prod-stock')?.value ?? 0),
                min_stock: Number(document.getElementById('prod-min-stock')?.value ?? 5),
                image_url: document.getElementById('prod-image-url')?.value.trim() || null,
                description: document.getElementById('prod-desc').value.trim(),
                model3d: document.getElementById('prod-model3d').value,
                is_active: document.getElementById('prod-active') ? document.getElementById('prod-active').checked : true
            };

            try {
                if (adminState.editingProductId) {
                    const res = await apiFetch(`/api/admin/products/${encodeURIComponent(adminState.editingProductId)}`, {
                        method: 'PUT',
                        body: JSON.stringify(payload)
                    });
                    if (res.ok) {
                        cancelEditProduct();
                        showToast('Producto actualizado correctamente en Supabase.');
                        await loadAllDashboardData();
                    } else {
                        const err = await res.json().catch(() => ({}));
                        showToast(err.error || `Error ${res.status} al actualizar.`, 4500);
                    }
                } else {
                    const res = await apiFetch('/api/admin/products', {
                        method: 'POST',
                        body: JSON.stringify(payload)
                    });
                    if (res.ok) {
                        e.target.reset();
                        const activeInput = document.getElementById('prod-active');
                        if (activeInput) activeInput.checked = true;
                        showToast('Producto agregado correctamente en Supabase.');
                        await loadAllDashboardData();
                    } else {
                        const err = await res.json().catch(() => ({}));
                        showToast(err.error || `Error ${res.status} al agregar.`, 4500);
                    }
                }
            } catch (err) {
                console.error('Error en productForm:', err);
                showToast('Error de conexión al guardar el producto.');
            }
        });
    }

    if (materialForm) {
        materialForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const payload = {
                name: document.getElementById('mat-name').value.trim(),
                category: document.getElementById('mat-category').value.trim(),
                unit: document.getElementById('mat-unit').value,
                stock: Number(document.getElementById('mat-stock').value),
                min_stock: Number(document.getElementById('mat-min-stock').value)
            };
            try {
                const res = await apiFetch('/api/admin/inventory/materials', {
                    method: 'POST',
                    body: JSON.stringify(payload)
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data.success) {
                    showToast(data.error || 'No se pudo registrar el material.', 4500);
                    return;
                }
                materialForm.reset();
                showToast(`Material "${data.material?.name || payload.name}" agregado.`);
                await loadAllDashboardData();
            } catch (_) {
                showToast('Error de conexión al guardar el material.');
            }
        });
    }

    if (couponForm) {
        couponForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            await apiFetch('/api/coupons', {
                method: 'POST',
                body: JSON.stringify({
                    code: document.getElementById('coup-code').value.trim(),
                    discountPercent: document.getElementById('coup-percent').value,
                    description: document.getElementById('coup-desc').value.trim()
                })
            });
            e.target.reset();
            loadAllDashboardData();
        });
    }
}