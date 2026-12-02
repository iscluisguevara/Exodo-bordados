/**
 * EXODO BORDADOS — Gestor Compartido de Sesión, Roles y Modal de Login
 * - Evaluador de roles insensible a mayúsculas/minúsculas y espacios (administrador / admin vs cliente)
 * - Modal inicial sin carrito con opción "Omitir por ahora" (sessionStorage)
 * - Botón / estado de sesión en la barra superior
 * - Redirección automática a ../admin/admin.html para administradores
 * - Gate de inicio de sesión únicamente al momento de pagar / ir al checkout
 */

(function () {
    const SESSION_STORAGE_KEY = 'atelier_auth_session';
    const ADMIN_TOKEN_KEY = 'exodo_admin_session_token';
    const MODAL_DISMISSED_KEY = 'exodo_login_modal_dismissed';
    const PRODUCTION_STAGES = [
        'Cotización',
        'Diseño aprobado',
        'En producción',
        'En bordado o impresión',
        'Empaque',
        'Enviado',
        'Entregado'
    ];

    let publicConfigPromise = null;
    let publicGoogleClientId = null;
    let activeOnSuccess = null;
    let activeModalMode = 'welcome';
    let modalMounted = false;
    let myOrdersModalMounted = false;
    let myAccountModalMounted = false;
    let googleRenderedForModal = false;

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

    function getAdminPageUrl() {
        return '../admin/admin.html';
    }

    function getHomePageUrl() {
        return '../home/index.html';
    }

    function escapeHtml(val) {
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function getSession() {
        try {
            const raw = localStorage.getItem(SESSION_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && parsed.user && parsed.user.email) {
                return parsed;
            }
        } catch (_) {}
        return null;
    }

    function saveSession(user, token, verifiedByServer = true) {
        const normalizedUser = {
            id: user.id || null,
            name: user.name || user.email.split('@')[0] || 'Cliente',
            email: user.email,
            phone: user.phone || '',
            role: String(user.role || 'cliente').trim(),
            provider: user.provider || user.authProvider || 'local',
            authProvider: user.authProvider || user.provider || 'local',
            billing: user.billing || null,
            googleJwt: user.googleJwt || null
        };

        const payload = {
            user: normalizedUser,
            token: token || null,
            verifiedByServer: Boolean(verifiedByServer)
        };

        localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload));

        if (isStaffRole(normalizedUser.role) && token) {
            sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
        } else {
            sessionStorage.removeItem(ADMIN_TOKEN_KEY);
        }

        renderAllNavbarAuthSlots();
        window.dispatchEvent(new CustomEvent('exodo:auth-changed', { detail: payload }));
        return payload;
    }

    async function logout({ redirectToHome = false } = {}) {
        localStorage.removeItem(SESSION_STORAGE_KEY);
        sessionStorage.removeItem(ADMIN_TOKEN_KEY);
        // Limpiar el flag de "Omitir por ahora" al cerrar sesión
        sessionStorage.removeItem(MODAL_DISMISSED_KEY);

        try {
            await fetch(getApiUrl('/api/auth/logout'), {
                method: 'POST',
                credentials: 'include'
            });
        } catch (_) {}

        renderAllNavbarAuthSlots();
        window.dispatchEvent(new CustomEvent('exodo:auth-changed', {
            detail: { user: null, token: null, verifiedByServer: false }
        }));

        if (redirectToHome) {
            window.location.href = getHomePageUrl();
        }
    }

    function redirectIfAdmin(user, token) {
        if (!user || !isStaffRole(user.role)) return false;
        if (token) {
            sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
        }
        window.location.href = getAdminPageUrl();
        return true;
    }

    function loadPublicConfig() {
        if (!publicConfigPromise) {
            publicConfigPromise = fetch(getApiUrl('/api/config/public'))
                .then(res => (res.ok ? res.json() : {}))
                .then(cfg => {
                    if (
                        cfg &&
                        cfg.googleClientId &&
                        cfg.googleClientId !== 'TU_GOOGLE_CLIENT_ID.apps.googleusercontent.com'
                    ) {
                        publicGoogleClientId = cfg.googleClientId;
                    }
                    return cfg || {};
                })
                .catch(() => ({}));
        }
        return publicConfigPromise;
    }

    function mountModalMarkup() {
        if (modalMounted || document.getElementById('exodo-auth-modal')) {
            modalMounted = true;
            return;
        }

        const wrapper = document.createElement('div');
        wrapper.id = 'exodo-auth-modal';
        wrapper.className = 'exodo-auth-backdrop hidden';
        wrapper.setAttribute('role', 'dialog');
        wrapper.setAttribute('aria-modal', 'true');
        wrapper.setAttribute('aria-labelledby', 'exodo-auth-modal-title');
        wrapper.innerHTML = `
            <div class="exodo-auth-dialog">
                <button type="button" class="exodo-auth-close" id="exodo-modal-close-btn" aria-label="Cerrar">✕</button>
                <p class="exodo-auth-eyebrow">EXODO BORDADOS • ACCESO</p>
                <h2 class="exodo-auth-title" id="exodo-auth-modal-title">Iniciar sesión</h2>
                <p class="exodo-auth-subtitle" id="exodo-auth-modal-subtitle">
                    Accede a tu cuenta para guardar tus diseños y pedidos, o continúa explorando el catálogo libremente.
                </p>

                <div id="exodo-modal-context-banner" class="exodo-auth-context-banner hidden"></div>

                <div class="exodo-auth-tabs" role="tablist">
                    <button type="button" class="exodo-auth-tab active" data-modal-tab="login">Iniciar Sesión</button>
                    <button type="button" class="exodo-auth-tab" data-modal-tab="register">Crear Cuenta</button>
                </div>

                <form id="exodo-modal-login-form" class="exodo-auth-form">
                    <div class="exodo-field">
                        <label for="exodo-modal-login-email">Correo electrónico</label>
                        <input type="email" id="exodo-modal-login-email" required placeholder="tu@correo.com" autocomplete="email">
                    </div>
                    <div class="exodo-field">
                        <label for="exodo-modal-login-password">Contraseña</label>
                        <input type="password" id="exodo-modal-login-password" required placeholder="••••••••" autocomplete="current-password">
                    </div>
                    <button type="submit" class="exodo-auth-submit" id="exodo-modal-login-submit">
                        Iniciar Sesión →
                    </button>
                </form>

                <form id="exodo-modal-register-form" class="exodo-auth-form hidden">
                    <div class="exodo-field">
                        <label for="exodo-modal-register-name">Nombre completo</label>
                        <input type="text" id="exodo-modal-register-name" required placeholder="Ej. María González" autocomplete="name">
                    </div>
                    <div class="exodo-field">
                        <label for="exodo-modal-register-email">Correo electrónico</label>
                        <input type="email" id="exodo-modal-register-email" required placeholder="tu@correo.com" autocomplete="email">
                    </div>
                    <div class="exodo-field">
                        <label for="exodo-modal-register-password">Contraseña (mín. 6 caracteres)</label>
                        <input type="password" id="exodo-modal-register-password" required minlength="6" placeholder="••••••••" autocomplete="new-password">
                    </div>
                    <button type="submit" class="exodo-auth-submit" id="exodo-modal-register-submit">
                        Crear Cuenta y Continuar →
                    </button>
                </form>

                <div id="exodo-modal-error" class="exodo-auth-error hidden" role="alert"></div>

                <div id="exodo-modal-google-section" class="exodo-google-section hidden">
                    <div class="exodo-auth-divider"><span>O CONTINÚA CON GOOGLE</span></div>
                    <div id="exodo-modal-google-btn" class="exodo-google-btn-wrap"></div>
                </div>

                <div class="exodo-auth-footer" id="exodo-modal-footer">
                    <button type="button" class="exodo-skip-btn" id="exodo-modal-skip-btn">
                        Omitir por ahora
                    </button>
                    <span class="exodo-skip-hint" id="exodo-modal-skip-hint">
                        Puedes explorar y diseñar tus prendas; solo te pediremos sesión al pagar.
                    </span>
                </div>
            </div>
        `;

        document.body.appendChild(wrapper);
        modalMounted = true;
        bindModalEvents();
    }

    function showModalError(msg) {
        const el = document.getElementById('exodo-modal-error');
        if (!el) return;
        if (!msg) {
            el.textContent = '';
            el.classList.add('hidden');
            return;
        }
        el.textContent = msg;
        el.classList.remove('hidden');
    }

    function switchModalTab(mode) {
        const isRegister = mode === 'register';
        document.querySelectorAll('.exodo-auth-tab').forEach(tab => {
            tab.classList.toggle('active', tab.dataset.modalTab === (isRegister ? 'register' : 'login'));
        });
        const loginForm = document.getElementById('exodo-modal-login-form');
        const registerForm = document.getElementById('exodo-modal-register-form');
        if (loginForm) loginForm.classList.toggle('hidden', isRegister);
        if (registerForm) registerForm.classList.toggle('hidden', !isRegister);
        showModalError('');
    }

    function completeModalAuth(user, token) {
        const saved = saveSession(user, token, true);
        // Si es administrador, redirige automáticamente al panel admin
        if (redirectIfAdmin(saved.user, saved.token)) {
            return;
        }

        const callback = activeOnSuccess;
        closeModal({ markDismissed: false });

        if (typeof callback === 'function') {
            callback(saved.user, saved.token);
        }
    }

    async function handleModalGoogleCredential(response) {
        if (!response || !response.credential) {
            showModalError('No se recibió una credencial válida de Google.');
            return;
        }
        showModalError('');
        try {
            const res = await fetch(getApiUrl('/api/auth/google'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                    credential: response.credential,
                    idToken: response.credential
                })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.verified || !data.user) {
                showModalError(data.error || 'No se pudo iniciar sesión con Google.');
                return;
            }
            completeModalAuth({
                ...data.user,
                googleJwt: response.credential
            }, data.token || null);
        } catch (_) {
            showModalError('Error de conexión al validar tu cuenta con Google.');
        }
    }

    async function ensureModalGoogleButton() {
        await loadPublicConfig();
        const section = document.getElementById('exodo-modal-google-section');
        const container = document.getElementById('exodo-modal-google-btn');
        if (!section || !container) return;

        if (!publicGoogleClientId) {
            section.classList.add('hidden');
            return;
        }

        section.classList.remove('hidden');

        let attempts = 0;
        const tryRender = () => {
            if (window.google && window.google.accounts && window.google.accounts.id) {
                container.innerHTML = '';
                window.google.accounts.id.initialize({
                    client_id: publicGoogleClientId,
                    callback: handleModalGoogleCredential,
                    ux_mode: 'popup',
                    context: 'signin',
                    auto_prompt: false
                });
                window.google.accounts.id.renderButton(container, {
                    type: 'standard',
                    shape: 'rectangular',
                    theme: 'filled_black',
                    text: 'continue_with',
                    size: 'large',
                    logo_alignment: 'left',
                    width: 340
                });
                googleRenderedForModal = true;
                return;
            }
            attempts += 1;
            if (attempts < 25) {
                setTimeout(tryRender, 200);
            }
        };

        if (!googleRenderedForModal || container.children.length === 0) {
            tryRender();
        }
    }

    function bindModalEvents() {
        const backdrop = document.getElementById('exodo-auth-modal');
        const closeBtn = document.getElementById('exodo-modal-close-btn');
        const skipBtn = document.getElementById('exodo-modal-skip-btn');
        const loginForm = document.getElementById('exodo-modal-login-form');
        const registerForm = document.getElementById('exodo-modal-register-form');

        document.querySelectorAll('.exodo-auth-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                switchModalTab(tab.dataset.modalTab);
            });
        });

        const dismissAction = () => {
            closeModal({ markDismissed: true });
        };

        if (closeBtn) closeBtn.addEventListener('click', dismissAction);
        if (skipBtn) skipBtn.addEventListener('click', dismissAction);

        if (backdrop) {
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop) {
                    dismissAction();
                }
            });
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && backdrop && !backdrop.classList.contains('hidden')) {
                dismissAction();
            }
        });

        if (loginForm) {
            loginForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                showModalError('');
                const email = document.getElementById('exodo-modal-login-email').value.trim();
                const password = document.getElementById('exodo-modal-login-password').value;
                const submitBtn = document.getElementById('exodo-modal-login-submit');

                if (!email || !password) {
                    showModalError('Ingresa tu correo electrónico y contraseña.');
                    return;
                }

                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.textContent = 'Verificando...';
                }

                try {
                    const res = await fetch(getApiUrl('/api/auth/login'), {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'include',
                        body: JSON.stringify({ email, password })
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data.success || !data.user) {
                        showModalError(data.error || 'Correo o contraseña incorrectos.');
                        return;
                    }
                    loginForm.reset();
                    completeModalAuth(data.user, data.token || null);
                } catch (_) {
                    showModalError('No se pudo conectar con el servidor. Verifica que el backend esté activo.');
                } finally {
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.textContent = 'Iniciar Sesión →';
                    }
                }
            });
        }

        if (registerForm) {
            registerForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                showModalError('');
                const name = document.getElementById('exodo-modal-register-name').value.trim();
                const email = document.getElementById('exodo-modal-register-email').value.trim();
                const password = document.getElementById('exodo-modal-register-password').value;
                const submitBtn = document.getElementById('exodo-modal-register-submit');

                if (!name || !email || !password) {
                    showModalError('Completa nombre, correo y contraseña.');
                    return;
                }

                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.textContent = 'Creando cuenta...';
                }

                try {
                    const res = await fetch(getApiUrl('/api/auth/register'), {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        credentials: 'include',
                        body: JSON.stringify({ name, email, password })
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data.success || !data.user) {
                        showModalError(data.error || 'No se pudo crear tu cuenta en la base de datos.');
                        return;
                    }
                    registerForm.reset();
                    completeModalAuth(data.user, data.token || null);
                } catch (_) {
                    showModalError('No se pudo conectar con el servidor para crear tu cuenta.');
                } finally {
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.textContent = 'Crear Cuenta y Continuar →';
                    }
                }
            });
        }
    }

    function openModal(options = {}) {
        mountModalMarkup();
        const backdrop = document.getElementById('exodo-auth-modal');
        const titleEl = document.getElementById('exodo-auth-modal-title');
        const subtitleEl = document.getElementById('exodo-auth-modal-subtitle');
        const contextBanner = document.getElementById('exodo-modal-context-banner');
        const skipBtn = document.getElementById('exodo-modal-skip-btn');
        const skipHint = document.getElementById('exodo-modal-skip-hint');

        activeModalMode = options.mode || 'login';
        activeOnSuccess = typeof options.onSuccess === 'function' ? options.onSuccess : null;

        switchModalTab(options.defaultTab === 'register' ? 'register' : 'login');
        showModalError('');

        if (activeModalMode === 'checkout') {
            if (titleEl) titleEl.textContent = 'Inicia sesión para continuar al pago';
            if (subtitleEl) {
                subtitleEl.textContent = options.subtitle || 'Tu diseño y tu carrito están guardados. Accede o crea tu cuenta para continuar con tu compra.';
            }
            if (contextBanner) {
                contextBanner.textContent = '✓ Tu carrito y personalización se conservan automáticamente al iniciar sesión.';
                contextBanner.classList.remove('hidden');
            }
            if (skipBtn) skipBtn.textContent = 'Volver sin pagar todavía';
            if (skipHint) skipHint.textContent = 'Puedes seguir editando tus prendas y volver al checkout cuando estés listo.';
        } else if (activeModalMode === 'admin_required') {
            if (titleEl) titleEl.textContent = 'Acceso al Panel Administrativo';
            if (subtitleEl) {
                subtitleEl.textContent = options.subtitle || 'Inicia sesión con tu cuenta de Administrador para acceder a la consola gerencial.';
            }
            if (contextBanner) {
                contextBanner.textContent = '🔒 La vista de administración está protegida y requiere una cuenta con rol de Administrador.';
                contextBanner.classList.remove('hidden');
            }
            if (skipBtn) skipBtn.textContent = 'Omitir por ahora';
            if (skipHint) skipHint.textContent = 'Continuar navegando en la tienda.';
        } else {
            if (titleEl) titleEl.textContent = options.title || 'Bienvenido a EXODO';
            if (subtitleEl) {
                subtitleEl.textContent = options.subtitle || 'Inicia sesión para gestionar tus pedidos o acceder a tu panel, o continúa explorando sin cuenta.';
            }
            if (contextBanner) {
                contextBanner.textContent = '';
                contextBanner.classList.add('hidden');
            }
            if (skipBtn) skipBtn.textContent = 'Omitir por ahora';
            if (skipHint) skipHint.textContent = 'Puedes explorar y diseñar tus prendas libremente; solo te pediremos sesión al pagar.';
        }

        if (backdrop) {
            backdrop.classList.remove('hidden');
        }
        ensureModalGoogleButton();

        setTimeout(() => {
            const emailInput = document.getElementById('exodo-modal-login-email');
            if (emailInput && options.defaultTab !== 'register') {
                emailInput.focus();
            }
        }, 60);
    }

    function closeModal({ markDismissed = false } = {}) {
        const backdrop = document.getElementById('exodo-auth-modal');
        if (backdrop) {
            backdrop.classList.add('hidden');
        }
        if (markDismissed) {
            sessionStorage.setItem(MODAL_DISMISSED_KEY, '1');
        }
        activeOnSuccess = null;
        showModalError('');
    }

    function normalizeOrderStageForClient(rawStage) {
        const raw = String(rawStage || 'Cotización').trim();
        if (PRODUCTION_STAGES.includes(raw)) return raw;
        if (stripAccents(raw).toLowerCase() === 'bordado/impresion') return 'En bordado o impresión';
        const match = PRODUCTION_STAGES.find(
            s => stripAccents(s).toLowerCase() === stripAccents(raw).toLowerCase()
        );
        return match || 'Cotización';
    }

    function mountMyOrdersModal() {
        if (myOrdersModalMounted || document.getElementById('exodo-my-orders-modal')) {
            myOrdersModalMounted = true;
            return;
        }
        const backdrop = document.createElement('div');
        backdrop.id = 'exodo-my-orders-modal';
        backdrop.className = 'exodo-auth-backdrop hidden';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-labelledby', 'exodo-my-orders-title');
        backdrop.innerHTML = `
            <div class="exodo-auth-dialog exodo-orders-dialog">
                <button type="button" class="exodo-auth-close" id="exodo-my-orders-close" aria-label="Cerrar">✕</button>
                <p class="exodo-auth-eyebrow">SEGUIMIENTO DE PRODUCCIÓN • 7 ETAPAS (RF-09)</p>
                <div class="exodo-orders-head">
                    <h2 class="exodo-auth-title" id="exodo-my-orders-title">Mis Pedidos</h2>
                    <button type="button" class="exodo-orders-refresh" id="exodo-my-orders-refresh">↻ Actualizar</button>
                </div>
                <p class="exodo-auth-subtitle" id="exodo-my-orders-subtitle">
                    Consulta el avance en tiempo real de tus prendas personalizadas en taller.
                </p>
                <div id="exodo-my-orders-body" class="exodo-orders-list"></div>
            </div>
        `;
        document.body.appendChild(backdrop);
        myOrdersModalMounted = true;

        const close = () => backdrop.classList.add('hidden');
        document.getElementById('exodo-my-orders-close')?.addEventListener('click', close);
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });
        document.getElementById('exodo-my-orders-refresh')?.addEventListener('click', () => {
            loadAndRenderMyOrders();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !backdrop.classList.contains('hidden')) close();
        });
    }

    async function loadAndRenderMyOrders() {
        const body = document.getElementById('exodo-my-orders-body');
        if (!body) return;
        const session = getSession();
        if (!session || !session.user) {
            body.innerHTML = '<p class="exodo-orders-empty">Inicia sesión para consultar tus pedidos.</p>';
            return;
        }

        body.innerHTML = '<p class="exodo-orders-loading">Cargando tus pedidos desde Supabase...</p>';

        try {
            const res = await fetch(getApiUrl('/api/orders/my-orders'), {
                headers: {
                    ...(session.token ? { Authorization: `Bearer ${session.token}` } : {})
                },
                credentials: 'include'
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) {
                body.innerHTML = `<div class="exodo-auth-error">${escapeHtml(data.error || 'No se pudieron consultar tus pedidos.')}</div>`;
                return;
            }

            const orders = Array.isArray(data.orders) ? data.orders : [];
            if (orders.length === 0) {
                body.innerHTML = `
                    <div class="exodo-orders-empty-box">
                        <p>Aún no tienes pedidos registrados con <strong>${escapeHtml(session.user.email)}</strong>.</p>
                        <a href="../Models/models.html" class="exodo-auth-submit" style="display:inline-block;width:auto;text-decoration:none;margin-top:0.75rem;">
                            Diseñar mi primera prenda en 3D →
                        </a>
                    </div>
                `;
                return;
            }

            body.innerHTML = orders.map(order => {
                const folio = order.folio || order.orderId || 'SIN-FOLIO';
                const stage = normalizeOrderStageForClient(order.status || order.production_stage);
                const stageIdx = Math.max(0, PRODUCTION_STAGES.indexOf(stage));
                const progressPercent = Math.round(((stageIdx + 1) / PRODUCTION_STAGES.length) * 100);
                const totalNum = Number(order.total ?? order.pricing?.total ?? 0);
                const dateStr = order.createdAt || order.created_at
                    ? new Date(order.createdAt || order.created_at).toLocaleDateString('es-MX', {
                          year: 'numeric', month: 'short', day: '2-digit'
                      })
                    : '';
                const items = Array.isArray(order.items) && order.items.length > 0
                    ? order.items
                    : (order.order ? [order.order] : []);
                const itemsText = items
                    .map(it => `${Number(it.quantity) || 1}× ${it.garmentName || 'Prenda'}`)
                    .join(' · ');

                const stepsHtml = PRODUCTION_STAGES.map((st, idx) => {
                    const cls = idx < stageIdx ? 'done' : (idx === stageIdx ? 'current' : '');
                    return `
                        <div class="exodo-stage-step ${cls}">
                            <span class="exodo-stage-dot">${idx < stageIdx ? '✓' : (idx + 1)}</span>
                            <span class="exodo-stage-label">${escapeHtml(st)}</span>
                        </div>
                    `;
                }).join('');

                return `
                    <article class="exodo-order-card">
                        <div class="exodo-order-top">
                            <div>
                                <strong class="exodo-order-folio">${escapeHtml(folio)}</strong>
                                <span class="exodo-order-date">${escapeHtml(dateStr)}</span>
                            </div>
                            <div class="exodo-order-right">
                                <span class="exodo-order-stage-pill">${escapeHtml(stage)}</span>
                                <strong class="exodo-order-total">$${totalNum.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MXN</strong>
                            </div>
                        </div>
                        <p class="exodo-order-items">${escapeHtml(itemsText || 'Pedido personalizado')}</p>
                        <div class="exodo-progress-track" aria-label="Progreso ${progressPercent}%">
                            <div class="exodo-progress-fill" style="width:${progressPercent}%;"></div>
                        </div>
                        <div class="exodo-stages-grid">
                            ${stepsHtml}
                        </div>
                    </article>
                `;
            }).join('');
        } catch (_) {
            body.innerHTML = '<div class="exodo-auth-error">Error de conexión al consultar tus pedidos.</div>';
        }
    }

    function openMyOrdersModal() {
        const session = getSession();
        if (!session || !session.user) {
            openModal({
                mode: 'login',
                subtitle: 'Inicia sesión para consultar el avance de tus pedidos.',
                onSuccess: () => openMyOrdersModal()
            });
            return;
        }
        mountMyOrdersModal();
        const backdrop = document.getElementById('exodo-my-orders-modal');
        if (backdrop) backdrop.classList.remove('hidden');
        loadAndRenderMyOrders();
    }

    function mountMyAccountModal() {
        if (myAccountModalMounted || document.getElementById('exodo-my-account-modal')) {
            myAccountModalMounted = true;
            return;
        }
        const backdrop = document.createElement('div');
        backdrop.id = 'exodo-my-account-modal';
        backdrop.className = 'exodo-auth-backdrop hidden';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-labelledby', 'exodo-my-account-title');
        backdrop.innerHTML = `
            <div class="exodo-auth-dialog exodo-orders-dialog" style="max-width: 580px;">
                <button type="button" class="exodo-auth-close" id="exodo-my-account-close" aria-label="Cerrar">✕</button>
                <p class="exodo-auth-eyebrow">MI CUENTA • PERFIL Y FACTURACIÓN (RF-03)</p>
                <h2 class="exodo-auth-title" id="exodo-my-account-title">Mi Perfil</h2>
                <p class="exodo-auth-subtitle">
                    Actualiza tus datos personales y guarda tu información fiscal para agilizar tus compras.
                </p>

                <form id="exodo-my-account-form" class="exodo-auth-form">
                    <div class="exodo-field">
                        <label for="exodo-acc-name">Nombre completo *</label>
                        <input type="text" id="exodo-acc-name" required placeholder="Tu nombre completo">
                    </div>
                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem;">
                        <div class="exodo-field">
                            <label for="exodo-acc-email">Correo electrónico</label>
                            <input type="email" id="exodo-acc-email" disabled style="opacity:0.7; cursor:not-allowed;">
                        </div>
                        <div class="exodo-field">
                            <label for="exodo-acc-phone">Teléfono / WhatsApp</label>
                            <input type="tel" id="exodo-acc-phone" placeholder="Ej. 868 123 4567">
                        </div>
                    </div>

                    <div class="exodo-auth-divider" style="margin:0.5rem 0;"><span>DATOS DE FACTURACIÓN (OPCIONAL)</span></div>

                    <div class="exodo-field">
                        <label for="exodo-acc-razon">Razón Social / Nombre Fiscal</label>
                        <input type="text" id="exodo-acc-razon" placeholder="Ej. Comercializadora del Norte S.A. de C.V.">
                    </div>
                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:0.75rem;">
                        <div class="exodo-field">
                            <label for="exodo-acc-rfc">RFC (12 o 13 caracteres)</label>
                            <input type="text" id="exodo-acc-rfc" maxlength="13" placeholder="XAXX010101000" style="text-transform:uppercase;">
                        </div>
                        <div class="exodo-field">
                            <label for="exodo-acc-cp">Código Postal</label>
                            <input type="text" id="exodo-acc-cp" maxlength="5" placeholder="87350" inputmode="numeric">
                        </div>
                    </div>
                    <div class="exodo-field">
                        <label for="exodo-acc-billing-email">Correo de facturación</label>
                        <input type="email" id="exodo-acc-billing-email" placeholder="facturacion@empresa.com">
                    </div>
                    <div class="exodo-field">
                        <label for="exodo-acc-address">Dirección fiscal</label>
                        <input type="text" id="exodo-acc-address" placeholder="Calle, número, colonia y ciudad">
                    </div>

                    <div id="exodo-acc-feedback" class="exodo-auth-context-banner hidden" style="margin-top:0.25rem;"></div>

                    <div style="display:flex; gap:0.75rem; margin-top:0.5rem;">
                        <button type="submit" class="exodo-auth-submit" id="exodo-acc-save-btn">Guardar Cambios</button>
                        <button type="button" class="exodo-orders-refresh" id="exodo-acc-go-orders" style="white-space:nowrap;">Ver Mis Pedidos</button>
                    </div>
                </form>
            </div>
        `;
        document.body.appendChild(backdrop);
        myAccountModalMounted = true;

        const close = () => backdrop.classList.add('hidden');
        document.getElementById('exodo-my-account-close')?.addEventListener('click', close);
        backdrop.addEventListener('click', (e) => {
            if (e.target === backdrop) close();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !backdrop.classList.contains('hidden')) close();
        });

        document.getElementById('exodo-acc-go-orders')?.addEventListener('click', () => {
            close();
            openMyOrdersModal();
        });

        document.getElementById('exodo-my-account-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const session = getSession();
            if (!session || !session.user) return;

            const feedback = document.getElementById('exodo-acc-feedback');
            const saveBtn = document.getElementById('exodo-acc-save-btn');
            const updatedName = document.getElementById('exodo-acc-name').value.trim();
            const updatedPhone = document.getElementById('exodo-acc-phone').value.trim();
            const billing = {
                razonSocial: document.getElementById('exodo-acc-razon').value.trim(),
                rfc: document.getElementById('exodo-acc-rfc').value.trim().toUpperCase(),
                cp: document.getElementById('exodo-acc-cp').value.trim(),
                email: document.getElementById('exodo-acc-billing-email').value.trim(),
                address: document.getElementById('exodo-acc-address').value.trim()
            };

            if (saveBtn) {
                saveBtn.disabled = true;
                saveBtn.textContent = 'Guardando...';
            }

            try {
                // Intenta sincronizar con backend si existe el endpoint, sin bloquear guardado local
                await fetch(getApiUrl('/api/auth/profile'), {
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(session.token ? { Authorization: `Bearer ${session.token}` } : {})
                    },
                    credentials: 'include',
                    body: JSON.stringify({ name: updatedName, phone: updatedPhone, billing })
                }).catch(() => {});

                const updatedUser = {
                    ...session.user,
                    name: updatedName || session.user.name,
                    phone: updatedPhone,
                    billing
                };
                saveSession(updatedUser, session.token, session.verifiedByServer);

                if (feedback) {
                    feedback.textContent = '✓ Datos personales y de facturación guardados correctamente.';
                    feedback.classList.remove('hidden');
                }
            } finally {
                if (saveBtn) {
                    saveBtn.disabled = false;
                    saveBtn.textContent = 'Guardar Cambios';
                }
            }
        });
    }

    function openMyAccountModal() {
        const session = getSession();
        if (!session || !session.user) {
            openModal({
                mode: 'login',
                subtitle: 'Inicia sesión para editar tu perfil y datos de facturación.',
                onSuccess: () => openMyAccountModal()
            });
            return;
        }
        mountMyAccountModal();
        const u = session.user;
        const b = u.billing || {};

        document.getElementById('exodo-acc-name').value = u.name || '';
        document.getElementById('exodo-acc-email').value = u.email || '';
        document.getElementById('exodo-acc-phone').value = u.phone || '';
        document.getElementById('exodo-acc-razon').value = b.razonSocial || '';
        document.getElementById('exodo-acc-rfc').value = b.rfc || '';
        document.getElementById('exodo-acc-cp').value = b.cp || '';
        document.getElementById('exodo-acc-billing-email').value = b.email || u.email || '';
        document.getElementById('exodo-acc-address').value = b.address || '';

        const feedback = document.getElementById('exodo-acc-feedback');
        if (feedback) {
            feedback.textContent = '';
            feedback.classList.add('hidden');
        }

        document.getElementById('exodo-my-account-modal')?.classList.remove('hidden');
    }

    function renderNavbarAuthSlot(container) {
        if (!container) return;
        const session = getSession();

        if (!session || !session.user) {
            container.innerHTML = `
                <button type="button" class="nav-auth-btn" data-exodo-open-login>Iniciar sesión</button>
            `;
            const loginBtn = container.querySelector('[data-exodo-open-login]');
            if (loginBtn) {
                loginBtn.addEventListener('click', () => {
                    openModal({ mode: 'login' });
                });
            }
            return;
        }

        const user = session.user;
        const displayName = user.name || user.email;
        const initial = (displayName.trim()[0] || 'U').toUpperCase();
        const staff = isStaffRole(user.role);
        const roleLabel = toCanonicalRole(user.role);
        const panelLabel = isAdminRole(user.role) ? 'Panel Admin' : 'Panel Taller';

        container.innerHTML = `
            <button type="button" class="nav-orders-btn" data-exodo-my-orders>Mis Pedidos</button>
            <div class="nav-user-session" title="Editar Mi Cuenta y Facturación (${escapeHtml(user.email)})">
                <button type="button" data-exodo-my-account style="display:flex; align-items:center; gap:0.55rem; background:none; border:none; padding:0; cursor:pointer; text-align:left; color:inherit;">
                    <span class="nav-user-avatar" aria-hidden="true">${escapeHtml(initial)}</span>
                    <div class="nav-user-meta">
                        <span class="nav-user-name">${escapeHtml(displayName)}</span>
                        <span class="nav-user-role">${escapeHtml(roleLabel)} • Mi Cuenta</span>
                    </div>
                </button>
                ${staff ? `<a href="${getAdminPageUrl()}" class="nav-admin-pill">${panelLabel}</a>` : ''}
                <button type="button" class="nav-logout-btn" data-exodo-logout>Cerrar sesión</button>
            </div>
        `;

        const myAccountBtn = container.querySelector('[data-exodo-my-account]');
        if (myAccountBtn) {
            myAccountBtn.addEventListener('click', openMyAccountModal);
        }

        const myOrdersBtn = container.querySelector('[data-exodo-my-orders]');
        if (myOrdersBtn) {
            myOrdersBtn.addEventListener('click', openMyOrdersModal);
        }

        const logoutBtn = container.querySelector('[data-exodo-logout]');
        if (logoutBtn) {
            logoutBtn.addEventListener('click', () => {
                logout({ redirectToHome: false });
            });
        }
    }

    function renderAllNavbarAuthSlots() {
        document.querySelectorAll('#nav-auth-slot, [data-exodo-auth-slot]').forEach(renderNavbarAuthSlot);
    }

    function maybeOpenInitialModal() {
        const params = new URLSearchParams(window.location.search);
        const authRequired = params.get('auth_required');
        const session = getSession();

        if (authRequired === 'admin') {
            if (window.history && window.history.replaceState) {
                params.delete('auth_required');
                const cleanUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
                window.history.replaceState({}, '', cleanUrl);
            }
            if (session && session.user && isStaffRole(session.user.role)) {
                redirectIfAdmin(session.user, session.token);
                return;
            }
            openModal({ mode: 'admin_required' });
            return;
        }

        // Si ya hay sesión activa o el usuario ya omitió el modal en esta visita/sesión, no reabrir
        if (session && session.user) return;
        if (sessionStorage.getItem(MODAL_DISMISSED_KEY) === '1') return;

        openModal({ mode: 'welcome' });
    }

    // Sincronizar entre pestañas
    window.addEventListener('storage', (e) => {
        if (e.key === SESSION_STORAGE_KEY) {
            renderAllNavbarAuthSlots();
        }
    });

    window.ExodoAuth = {
        SESSION_STORAGE_KEY,
        ADMIN_TOKEN_KEY,
        MODAL_DISMISSED_KEY,
        PRODUCTION_STAGES,
        normalizeRoleKey,
        toCanonicalRole,
        isAdminRole,
        isStaffRole,
        getApiUrl,
        getAdminPageUrl,
        getHomePageUrl,
        getSession,
        saveSession,
        logout,
        redirectIfAdmin,
        loadPublicConfig,
        openModal,
        closeModal,
        openMyOrdersModal,
        renderNavbarAuthSlot,
        renderAllNavbarAuthSlots,
        maybeOpenInitialModal
    };
})();
