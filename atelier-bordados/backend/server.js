/**
 * EXODO BORDADOS — Backend API (Node.js + Express + Supabase PostgreSQL + Mercado Pago)
 * Preparado para desarrollo local, producción en AWS EC2 y despliegue serverless en Vercel
 */

const path = require('path');
const fs = require('fs');

// Cargar variables desde .env únicamente si no están ya definidas en el entorno (Vercel / EC2)
const envFilePath = path.join(__dirname, '.env');
if (!process.env.VERCEL && fs.existsSync(envFilePath)) {
    require('dotenv').config({ path: envFilePath, override: false });
} else {
    require('dotenv').config({ override: false });
}

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const {
    sendOrderNotificationEmail,
    getEmailEventForStage
} = require('./emailService');

let Pool = null;
try {
    ({ Pool } = require('pg'));
} catch (_) {
    console.warn('[AVISO] El paquete "pg" no está instalado aún. Ejecuta "npm install" en /backend para conexión directa a PostgreSQL.');
}

let MercadoPagoConfig = null;
let Preference = null;
let Payment = null;
try {
    ({ MercadoPagoConfig, Preference, Payment } = require('mercadopago'));
} catch (_) {
    console.warn('[AVISO] El paquete "mercadopago" no está instalado aún. Ejecuta "npm install mercadopago" en /backend.');
}

const app = express();
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const PORT = process.env.PORT || 3000;
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'TU_GOOGLE_CLIENT_ID.apps.googleusercontent.com';
const AUTH_SECRET = process.env.AUTH_SECRET || 'atelier_hilo_dev_secret_cambia_en_produccion';
const TAX_RATE = Number.isFinite(Number(process.env.TAX_RATE)) ? Number(process.env.TAX_RATE) : 0.16;

// Credenciales de Mercado Pago desde variables de entorno (jamás se exponen al frontend ni hay tokens TEST hardcodeados)
const MP_ACCESS_TOKEN = String(process.env.MP_ACCESS_TOKEN || '').trim();
const IS_MP_CONFIGURED = Boolean(
    MercadoPagoConfig &&
    Preference &&
    MP_ACCESS_TOKEN &&
    !MP_ACCESS_TOKEN.includes('TU_MP_ACCESS_TOKEN')
);

function getMercadoPagoMode() {
    if (!IS_MP_CONFIGURED) return 'UNCONFIGURED';
    if (MP_ACCESS_TOKEN.startsWith('APP_USR-')) return 'PROD';
    if (MP_ACCESS_TOKEN.startsWith('TEST-')) return 'SANDBOX';
    return 'PROD';
}

function getMercadoPagoClient() {
    if (!IS_MP_CONFIGURED) return null;
    return new MercadoPagoConfig({
        accessToken: MP_ACCESS_TOKEN,
        options: { timeout: 10000 }
    });
}

// Configuración exclusiva del Administrador desde variables de entorno (.env / Vercel)
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || '').trim();
const RAW_ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();
const ADMIN_PASSWORD_HASH = String(process.env.ADMIN_PASSWORD_HASH || '').trim() ||
    (RAW_ADMIN_PASSWORD
        ? `e8a4f2c91b7d3056a9c2e4f180b3d7a5:${crypto.scryptSync(RAW_ADMIN_PASSWORD, 'e8a4f2c91b7d3056a9c2e4f180b3d7a5', 64).toString('hex')}`
        : '');
const ADMIN_COOKIE_NAME = 'exodo_admin_token';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas

const CANONICAL_ROLES = ['Administrador', 'Diseñador', 'Producción', 'Ventas', 'cliente'];
const STAFF_ROLES = ['Administrador', 'Diseñador', 'Producción', 'Ventas'];
const VALID_ROLES = ['Administrador', 'admin', 'Diseñador', 'Producción', 'Ventas', 'Cliente', 'cliente'];
const NON_ADMIN_ROLES = ['Diseñador', 'Producción', 'Ventas', 'Cliente', 'cliente'];
const DEFAULT_PUBLIC_ROLE = 'cliente';
const VALID_PAYMENT_METHODS = [
    'mercadopago',
    'Mercado Pago',
    'card',
    'transfer',
    'SPEI',
    'paypal',
    'PayPal',
    'branch',
    'Pago en sucursal'
];

function normalizePaymentMethod(rawMethod) {
    const key = stripAccents(rawMethod || 'Pago en sucursal').trim().toLowerCase();
    if (key === 'pago en sucursal' || key === 'sucursal' || key === 'branch') {
        return {
            method: 'Pago en sucursal',
            methodLabel: 'Pago en sucursal',
            defaultStatus: 'PENDIENTE_SUCURSAL'
        };
    }
    if (key === 'mercado pago' || key === 'mercadopago') {
        return {
            method: 'Mercado Pago',
            methodLabel: 'Mercado Pago Checkout Pro',
            defaultStatus: 'pending'
        };
    }
    if (key === 'spei' || key === 'transfer' || key === 'transferencia' || key === 'transferencia spei') {
        return {
            method: 'SPEI',
            methodLabel: 'Transferencia Bancaria SPEI',
            defaultStatus: 'PENDIENTE_COMPROBANTE_SPEI'
        };
    }
    if (key === 'paypal') {
        return {
            method: 'PayPal',
            methodLabel: 'PayPal',
            defaultStatus: 'PAGADO'
        };
    }
    if (key === 'card' || key === 'tarjeta' || key === 'tarjeta directa') {
        return {
            method: 'card',
            methodLabel: 'Tarjeta de Crédito / Débito',
            defaultStatus: 'PAGADO'
        };
    }
    return null;
}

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
    return map[normalizeRoleKey(role)] || DEFAULT_PUBLIC_ROLE;
}

function isAdminRole(role) {
    return normalizeRoleKey(role) === 'administrador';
}

function isStaffRole(role) {
    return ['administrador', 'disenador', 'produccion', 'ventas'].includes(normalizeRoleKey(role));
}

function isPaidPaymentStatus(status) {
    const normalized = String(status || '').trim().toLowerCase();
    return ['pagado', 'pagado_simulado', 'approved', 'paid'].includes(normalized);
}

// Etapas oficiales de producción para pedidos (RF-09: 7 etapas exactas)
const PRODUCTION_STAGES = [
    'Cotización',
    'Diseño aprobado',
    'En producción',
    'En bordado o impresión',
    'Empaque',
    'Enviado',
    'Entregado'
];

const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// ============================================================================
// CONEXIÓN A SUPABASE (PostgreSQL Shared Pooler puerto 6543 con SSL)
// ============================================================================
const RAW_DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_STORAGE_KEY = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || ''
).trim();
const SUPABASE_QUOTES_BUCKET = String(process.env.SUPABASE_QUOTES_BUCKET || 'quotes-logos').trim();
const IS_SUPABASE_CONFIGURED = Boolean(
    Pool &&
    RAW_DATABASE_URL &&
    /^postgres(ql)?:\/\//i.test(RAW_DATABASE_URL) &&
    !RAW_DATABASE_URL.includes('[TU_PASSWORD_DB]') &&
    !RAW_DATABASE_URL.includes('[DB-PASSWORD]')
);

const normalizedDatabaseUrl = RAW_DATABASE_URL.replace(
    /([?&])sslmode=[^&]*(&|$)/i,
    (match, prefix, suffix) => (suffix ? prefix : '')
);

const dbPool = IS_SUPABASE_CONFIGURED
    ? new Pool({
          connectionString: normalizedDatabaseUrl,
          ssl: { rejectUnauthorized: false },
          max: Number(process.env.PG_POOL_MAX) || (IS_SERVERLESS ? 3 : 10),
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 15000
      })
    : null;

if (dbPool) {
    dbPool.on('error', (err) => {
        console.error('[Supabase Pool Error]:', err.message);
    });
}

// Rutas de almacenamiento local (solo lectura en Vercel; escritura local solo en desarrollo/EC2)
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const COUPONS_FILE = path.join(DATA_DIR, 'coupons.json');

const DEFAULT_COUPONS = [
    {
        code: 'EXODO10',
        discount_type: 'percentage',
        type: 'percentage',
        discount_value: 10,
        value: 10,
        min_subtotal: 0,
        minSubtotal: 0,
        active: true,
        expires_at: '2027-12-31T23:59:59.000Z',
        expiresAt: '2027-12-31T23:59:59.000Z',
        description: '10% de descuento en tu pedido personalizado'
    },
    {
        code: 'ATELIER150',
        discount_type: 'fixed',
        type: 'fixed',
        discount_value: 150,
        value: 150,
        min_subtotal: 600,
        minSubtotal: 600,
        active: true,
        expires_at: '2027-12-31T23:59:59.000Z',
        expiresAt: '2027-12-31T23:59:59.000Z',
        description: '$150 MXN de descuento en compras desde $600 MXN'
    },
    {
        code: 'MAYOREO20',
        discount_type: 'percentage',
        type: 'percentage',
        discount_value: 20,
        value: 20,
        min_subtotal: 2000,
        minSubtotal: 2000,
        active: true,
        expires_at: '2027-12-31T23:59:59.000Z',
        expiresAt: '2027-12-31T23:59:59.000Z',
        description: '20% de descuento en pedidos de mayoreo desde $2,000 MXN'
    },
    {
        code: 'EXPIRADO50',
        discount_type: 'percentage',
        type: 'percentage',
        discount_value: 50,
        value: 50,
        min_subtotal: 0,
        minSubtotal: 0,
        active: true,
        expires_at: '2025-01-01T00:00:00.000Z',
        expiresAt: '2025-01-01T00:00:00.000Z',
        description: 'Cupón de prueba vencido'
    }
];

if (!IS_SERVERLESS) {
    try {
        fs.mkdirSync(UPLOADS_DIR, { recursive: true });
        fs.mkdirSync(DATA_DIR, { recursive: true });
        if (!fs.existsSync(ORDERS_FILE)) {
            fs.writeFileSync(ORDERS_FILE, JSON.stringify([], null, 2), 'utf8');
        }
        if (!fs.existsSync(USERS_FILE)) {
            fs.writeFileSync(USERS_FILE, JSON.stringify([], null, 2), 'utf8');
        }
        if (!fs.existsSync(COUPONS_FILE)) {
            fs.writeFileSync(COUPONS_FILE, JSON.stringify(DEFAULT_COUPONS, null, 2), 'utf8');
        }
    } catch (fsErr) {
        console.warn('[Filesystem Init]: Entorno sin escritura local persistente, usando Supabase PostgreSQL:', fsErr.message);
    }
}

// ============================================================================
// UTILIDADES CRIPTOGRÁFICAS, SESIONES Y NORMALIZACIÓN
// ============================================================================
function readJsonArray(filePath, fallback = []) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        return raw.trim() ? JSON.parse(raw) : fallback;
    } catch (err) {
        console.error(`Error leyendo ${filePath}:`, err.message);
        return fallback;
    }
}

function writeJsonArray(filePath, data) {
    if (IS_SERVERLESS) return;
    try {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    } catch (err) {
        console.warn(`[Filesystem Warning] No se pudo escribir en ${filePath}:`, err.message);
    }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const derivedKey = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derivedKey}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
    const [salt, originalHex] = storedHash.split(':');
    if (!salt || !originalHex) return false;
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    const originalBuf = Buffer.from(originalHex, 'hex');
    if (derivedBuf.length !== originalBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function isReservedAdminEmail(email) {
    if (!email || !ADMIN_EMAIL) return false;
    return String(email).trim().toLowerCase() === ADMIN_EMAIL.toLowerCase();
}

function createSessionToken(user) {
    const now = Date.now();
    const payload = {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        authProvider: user.authProvider || 'local',
        iat: now,
        exp: now + SESSION_TTL_MS
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const signature = crypto
        .createHmac('sha256', AUTH_SECRET)
        .update(encoded)
        .digest('base64url');
    return `${encoded}.${signature}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [encoded, signature] = token.split('.');
    if (!encoded || !signature) return null;
    const expectedSig = crypto
        .createHmac('sha256', AUTH_SECRET)
        .update(encoded)
        .digest('base64url');
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
    }
    try {
        const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (decoded.exp && Date.now() > decoded.exp) {
            return null;
        }
        return decoded;
    } catch (_) {
        return null;
    }
}

function parseCookies(cookieHeader = '') {
    const cookies = {};
    if (!cookieHeader) return cookies;
    cookieHeader.split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx > -1) {
            const key = pair.slice(0, idx).trim();
            const val = decodeURIComponent(pair.slice(idx + 1).trim());
            cookies[key] = val;
        }
    });
    return cookies;
}

function extractTokenFromRequest(req) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
        const bearer = authHeader.slice(7).trim();
        if (bearer) return bearer;
    }
    const cookies = parseCookies(req.headers.cookie || '');
    return cookies[ADMIN_COOKIE_NAME] || null;
}

function setAdminSessionCookie(res, token) {
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const isProd = process.env.NODE_ENV === 'production';
    const cookieParts = [
        `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAgeSec}`
    ];
    if (isProd) cookieParts.push('Secure');
    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearAdminSessionCookie(res) {
    res.setHeader(
        'Set-Cookie',
        `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    );
}

function sanitizeUser(user) {
    const provider = user.provider || user.authProvider || user.auth_provider || 'local';
    return {
        id: user.id,
        name: user.name || user.full_name || 'Cliente',
        email: user.email,
        role: user.role || DEFAULT_PUBLIC_ROLE,
        provider,
        authProvider: provider,
        avatarUrl: user.avatarUrl || user.avatar_url || user.picture || null,
        billing: user.billing || null,
        createdAt: user.createdAt || user.created_at
    };
}

function ensureValidUuid(candidateId) {
    const str = String(candidateId || '').trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str)) {
        return str.toLowerCase();
    }
    return crypto.randomUUID();
}

function normalizeBilling(billing) {
    if (!billing || typeof billing !== 'object') return null;
    const cleaned = {
        razonSocial: String(billing.razonSocial || '').trim(),
        rfc: String(billing.rfc || '').trim().toUpperCase(),
        billingEmail: String(billing.billingEmail || '').trim(),
        fiscalAddress: String(billing.fiscalAddress || '').trim(),
        postalCode: String(billing.postalCode || '').trim()
    };
    const hasAnyValue = Object.values(cleaned).some(Boolean);
    return hasAnyValue ? cleaned : null;
}

function normalizeProductionStage(stage) {
    const raw = String(stage || '').trim();
    if (PRODUCTION_STAGES.includes(raw)) return raw;
    const key = stripAccents(raw).toLowerCase();
    if (key === 'cotizacion' || key === 'en_cola_de_taller') return 'Cotización';
    if (key === 'diseno aprobado') return 'Diseño aprobado';
    if (key === 'en produccion') return 'En producción';
    if (key === 'en bordado o impresion' || key === 'bordado/impresion') return 'En bordado o impresión';
    if (key === 'empaque') return 'Empaque';
    if (key === 'enviado') return 'Enviado';
    if (key === 'entregado') return 'Entregado';
    return 'Cotización';
}

function mapOrderRowToRecord(row) {
    if (!row) return null;
    const folio = row.folio || row.orderId || `AH-2026-${row.id || '0000'}`;
    const rawItems = Array.isArray(row.items) && row.items.length > 0
        ? row.items
        : (row.order ? [row.order] : []);

    const normalizedItems = rawItems.map((item, idx) => {
        const unitPrice = Number(item.unitPrice ?? item.price ?? 0);
        const quantity = Math.max(1, parseInt(item.quantity, 10) || 1);
        const lineTotal = Number(item.lineTotal ?? (unitPrice * quantity));
        return {
            itemIndex: item.itemIndex || idx + 1,
            garmentType: item.garmentType || 'custom',
            garmentName: item.garmentName || 'Prenda Personalizada',
            technique: item.technique || 'embroidery',
            techniqueName: item.techniqueName || 'Bordado 3D de Alta Precisión',
            unitPrice,
            price: unitPrice,
            quantity,
            lineTotal,
            fabricColor: item.fabricColor || '#181818',
            fabricColorName: item.fabricColorName || null,
            logoX: Number(item.logoX ?? 0.22),
            logoY: Number(item.logoY ?? 0.20),
            logoScale: Number(item.logoScale ?? 0.26),
            stitchDensity: Number(item.stitchDensity ?? 3),
            stitchCount: Number(item.stitchCount ?? 4200),
            printAreaCm2: item.printAreaCm2 ? Number(item.printAreaCm2) : null,
            embroideryImageUrl: item.embroideryImageUrl || null
        };
    });

    const primaryItem = normalizedItems[0] || {
        garmentName: 'Pedido Personalizado',
        techniqueName: 'Bordado / Impresión',
        unitPrice: 0,
        price: 0,
        quantity: 1,
        lineTotal: 0
    };

    const computedSubtotal = normalizedItems.reduce((acc, i) => acc + Number(i.lineTotal || 0), 0);
    const subtotal = Number(row.subtotal ?? row.pricing?.subtotal ?? computedSubtotal);
    const discount = Number(row.discount ?? row.pricing?.discount ?? 0);
    const tax = Number(row.tax ?? row.pricing?.tax ?? 0);
    const total = Number(row.total ?? row.pricing?.total ?? (subtotal - discount + tax));

    const customerName = row.customer_name || row.user?.name || 'Cliente';
    const customerEmail = row.customer_email || row.user?.email || '';
    const customerRole = row.customer_role || row.user?.role || 'Cliente';

    const paymentDetails = row.payment_details || row.payment || {};
    const paymentMethod = row.payment_method || paymentDetails.method || 'branch';
    const paymentStatus = row.payment_status || paymentDetails.status || 'PENDIENTE';
    const productionStage = normalizeProductionStage(row.production_stage || row.status);
    const createdAt = row.created_at
        ? new Date(row.created_at).toISOString()
        : (row.createdAt || new Date().toISOString());

    return {
        id: row.id || folio,
        folio,
        orderId: folio,
        created_at: createdAt,
        createdAt,
        production_stage: productionStage,
        status: productionStage,
        customer_name: customerName,
        customer_email: customerEmail,
        user: {
            name: customerName,
            email: customerEmail,
            role: customerRole
        },
        billing: row.billing || null,
        items: normalizedItems,
        order: primaryItem,
        subtotal,
        discount,
        tax,
        total,
        coupon_code: row.coupon_code || row.pricing?.coupon?.code || null,
        pricing: {
            subtotal,
            discount,
            taxRate: TAX_RATE,
            tax,
            total,
            currency: 'MXN',
            coupon: row.pricing?.coupon || (row.coupon_code ? { code: row.coupon_code } : null)
        },
        payment_method: paymentMethod,
        payment_status: paymentStatus,
        payment: {
            method: paymentMethod,
            methodLabel: paymentDetails.methodLabel || (paymentMethod === 'mercadopago' ? 'Mercado Pago Checkout Pro' : paymentMethod),
            status: paymentStatus,
            reference: paymentDetails.reference || `REF-${folio}`,
            preferenceId: paymentDetails.preferenceId || null,
            paymentId: paymentDetails.paymentId || null,
            init_point: paymentDetails.init_point || null,
            sandbox_init_point: paymentDetails.sandbox_init_point || null,
            cardLast4: paymentDetails.cardLast4 || null,
            cardHolder: paymentDetails.cardHolder || null,
            paypalEmail: paymentDetails.paypalEmail || null
        }
    };
}

function mapCouponRowToRecord(row) {
    if (!row) return null;
    const code = String(row.code || '').trim().toUpperCase();
    const discountType = (row.discount_type || row.type || 'percentage') === 'fixed' ? 'fixed' : 'percentage';
    const discountValue = Number(row.discount_value ?? row.value ?? row.discountPercent ?? 0);
    const minSubtotal = Number(row.min_subtotal ?? row.minSubtotal ?? 0);
    const active = row.active !== undefined ? Boolean(row.active) : true;
    const expiresAt = row.expires_at
        ? new Date(row.expires_at).toISOString()
        : (row.expiresAt || '2027-12-31T23:59:59.000Z');
    const description = String(row.description || '').trim();

    return {
        code,
        discount_type: discountType,
        type: discountType,
        discount_value: discountValue,
        value: discountValue,
        discountPercent: discountType === 'percentage' ? discountValue : 0,
        min_subtotal: minSubtotal,
        minSubtotal,
        active,
        expires_at: expiresAt,
        expiresAt,
        description
    };
}

// ============================================================================
// CAPA DE PERSISTENCIA: SUPABASE POSTGRESQL (users, coupons, orders)
// ============================================================================
function ensureLocalAdminAccount() {
    if (IS_SERVERLESS || IS_SUPABASE_CONFIGURED || !ADMIN_EMAIL || !ADMIN_PASSWORD_HASH) return;
    const users = readJsonArray(USERS_FILE, []);
    const idx = users.findIndex(u => String(u.email || '').toLowerCase() === ADMIN_EMAIL.toLowerCase());
    const adminRecord = {
        id: idx !== -1 && users[idx].id ? ensureValidUuid(users[idx].id) : crypto.randomUUID(),
        name: 'Administrador General Éxodo',
        email: ADMIN_EMAIL,
        passwordHash: ADMIN_PASSWORD_HASH,
        role: 'Administrador',
        provider: 'local',
        authProvider: 'local',
        googleId: null,
        googleOauthDisabled: true,
        billing: null,
        createdAt: idx !== -1 && users[idx].createdAt ? users[idx].createdAt : new Date().toISOString()
    };
    if (idx === -1) {
        users.push(adminRecord);
    } else {
        users[idx] = { ...users[idx], ...adminRecord };
    }
    writeJsonArray(USERS_FILE, users);
}

let dbInitPromise = null;

async function ensureSupabaseDatabaseAndAdmin() {
    ensureLocalAdminAccount();
    if (!dbPool) return;
    try {
        if (ADMIN_EMAIL && ADMIN_PASSWORD_HASH) {
            await dbPool.query(
                `INSERT INTO public.users (
                    id, name, full_name, email, password_hash, role, auth_provider, google_id, google_oauth_disabled, billing
                ) VALUES ($1, $2, $2, $3, $4, 'Administrador', 'local', NULL, TRUE, NULL)
                ON CONFLICT (email) DO UPDATE SET
                    password_hash = EXCLUDED.password_hash,
                    role = 'Administrador',
                    auth_provider = 'local',
                    google_id = NULL,
                    google_oauth_disabled = TRUE,
                    updated_at = NOW()`,
                [crypto.randomUUID(), 'Administrador General Éxodo', ADMIN_EMAIL, ADMIN_PASSWORD_HASH]
            );
        }
        await ensureQuotesTableReady();
        await ensureOrdersSchemaReady();
        await ensureUserProfileColumnsReady();
        await ensureProductsTable();
        await ensureInventoryMaterialsTable();
        console.log('[Supabase PostgreSQL] Conexión verificada, tablas quotes/orders/users/products/inventory_materials y cuenta Administrador aseguradas.');
    } catch (err) {
        console.error('[Supabase PostgreSQL] Aviso al verificar cuenta Administrador inicial:', err.message);
    }
}

let userProfileColsReadyPromise = null;

async function ensureUserProfileColumnsReady() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return;
    if (!userProfileColsReadyPromise) {
        userProfileColsReadyPromise = (async () => {
            const stmts = [
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS phone TEXT;',
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS address TEXT;',
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS rfc TEXT;',
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS razon_social TEXT;',
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS codigo_postal VARCHAR(15);',
                'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS regimen_fiscal TEXT;'
            ];
            for (const sql of stmts) {
                try {
                    await dbPool.query(sql);
                } catch (e) {
                    console.warn('[Supabase Users Profile DDL Notice]:', e.message);
                }
            }
        })().catch((err) => {
            userProfileColsReadyPromise = null;
            console.warn('[Supabase Users Profile Schema Warning]:', err.message);
        });
    }
    return userProfileColsReadyPromise;
}

let ordersSchemaReadyPromise = null;
let ordersTableColumnsCache = null;

async function fetchOrdersTableColumns() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return null;
    try {
        const { rows } = await dbPool.query(
            `SELECT column_name
             FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'orders'`
        );
        const cols = new Set(rows.map(r => String(r.column_name || '').toLowerCase()));
        if (cols.size > 0) {
            ordersTableColumnsCache = cols;
        }
        return ordersTableColumnsCache;
    } catch (err) {
        console.warn('[Supabase Orders Columns Inspect Warning]:', err.message);
        return ordersTableColumnsCache;
    }
}

async function dropOrdersStageCheckConstraints() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return;
    // Eliminar dinámicamente cualquier constraint CHECK viejo sobre status o production_stage
    try {
        const { rows } = await dbPool.query(
            `SELECT c.conname
             FROM pg_constraint c
             JOIN pg_class t ON c.conrelid = t.oid
             JOIN pg_namespace n ON t.relnamespace = n.oid
             WHERE n.nspname = 'public'
               AND t.relname = 'orders'
               AND c.contype = 'c'
               AND (
                   pg_get_constraintdef(c.oid) ILIKE '%status%'
                   OR pg_get_constraintdef(c.oid) ILIKE '%production_stage%'
               )`
        );
        for (const row of rows) {
            const safeName = String(row.conname || '').replace(/"/g, '""');
            if (safeName) {
                try {
                    await dbPool.query(`ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS "${safeName}";`);
                } catch (dropErr) {
                    console.warn(`[Supabase Drop Constraint ${safeName} Warning]:`, dropErr.message);
                }
            }
        }
    } catch (err) {
        // Fallback directo por nombres conocidos si pg_constraint no está disponible
        for (const knownName of ['orders_production_stage_check', 'orders_status_check']) {
            try {
                await dbPool.query(`ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS ${knownName};`);
            } catch (_) {}
        }
        console.warn('[Supabase Orders Check Constraints Inspect Warning]:', err.message);
    }
}

async function ensureOrdersSchemaReady(forceRefresh = false) {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return null;
    if (forceRefresh) {
        ordersSchemaReadyPromise = null;
        ordersTableColumnsCache = null;
    }
    if (!ordersSchemaReadyPromise) {
        ordersSchemaReadyPromise = (async () => {
            await dropOrdersStageCheckConstraints();

            const ddlStatements = [
                "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status VARCHAR(60) DEFAULT 'Cotización';",
                "ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS production_stage VARCHAR(60) DEFAULT 'Cotización';",
                'ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();'
            ];
            for (const sql of ddlStatements) {
                try {
                    await dbPool.query(sql);
                } catch (ddlErr) {
                    console.warn('[Supabase Orders DDL Notice]:', ddlErr.message);
                }
            }

            const cols = await fetchOrdersTableColumns();
            if (cols && cols.has('production_stage')) {
                try {
                    await dbPool.query("UPDATE public.orders SET production_stage = 'En bordado o impresión' WHERE production_stage = 'Bordado/Impresión';");
                } catch (_) {}
            }
            if (cols && cols.has('status') && cols.has('production_stage')) {
                try {
                    await dbPool.query("UPDATE public.orders SET status = production_stage WHERE status IS NULL OR status = '' OR status = 'Bordado/Impresión';");
                } catch (_) {}
            }
            return cols;
        })().catch((err) => {
            ordersSchemaReadyPromise = null;
            console.warn('[Supabase Orders Schema Notice]:', err.message);
            return null;
        });
    }
    return ordersSchemaReadyPromise;
}

let quotesTableReadyPromise = null;

async function ensureQuotesTableReady() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return;
    if (!quotesTableReadyPromise) {
        quotesTableReadyPromise = (async () => {
            await dbPool.query(`
                CREATE TABLE IF NOT EXISTS public.quotes (
                    id BIGSERIAL PRIMARY KEY,
                    quote_id VARCHAR(32) UNIQUE NOT NULL,
                    name VARCHAR(150) NOT NULL,
                    email VARCHAR(255) NOT NULL,
                    category VARCHAR(150) NOT NULL,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    notes TEXT NOT NULL DEFAULT '',
                    logo_url TEXT NULL,
                    logo_name VARCHAR(255) NULL,
                    status VARCHAR(60) NOT NULL DEFAULT 'Cotización',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            await dbPool.query('ALTER TABLE public.quotes ADD COLUMN IF NOT EXISTS logo_url TEXT;');
            await dbPool.query('ALTER TABLE public.quotes ADD COLUMN IF NOT EXISTS logo_name VARCHAR(255);');
        })().catch((err) => {
            quotesTableReadyPromise = null;
            console.error('[Supabase Quotes Schema Error]:', err.message);
            throw err;
        });
    }
    return quotesTableReadyPromise;
}

function ensureDbReady() {
    return Promise.resolve();
}

if (require.main === module && dbPool) {
    ensureSupabaseDatabaseAndAdmin().catch(() => {});
}

function mapUserRowFromDb(r) {
    if (!r) return null;
    const provider = r.provider || r.auth_provider || 'local';
    return {
        id: r.id,
        name: r.name || r.full_name || 'Cliente',
        fullName: r.full_name || r.name || 'Cliente',
        email: r.email,
        passwordHash: r.password_hash || null,
        role: r.role || DEFAULT_PUBLIC_ROLE,
        provider,
        authProvider: provider,
        googleId: r.google_id || null,
        avatarUrl: r.avatar_url || null,
        googleOauthDisabled: Boolean(r.google_oauth_disabled),
        billing: r.billing || null,
        createdAt: r.created_at,
        updatedAt: r.updated_at
    };
}

async function findUserByEmail(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        try {
            const { rows } = await dbPool.query(
                'SELECT * FROM public.users WHERE LOWER(email) = LOWER($1) LIMIT 1',
                [cleanEmail]
            );
            return rows.length > 0 ? mapUserRowFromDb(rows[0]) : null;
        } catch (err) {
            console.error('[Supabase Auth Error] Error consultando usuario en public.users:', err);
            throw err;
        }
    }

    // Fallback local únicamente cuando Supabase NO está configurado (entorno offline sin DATABASE_URL)
    if (ADMIN_EMAIL && ADMIN_PASSWORD_HASH && cleanEmail === ADMIN_EMAIL.toLowerCase()) {
        return {
            id: '6b77fe9b-c3ae-4cf8-aa95-294f878c1afe',
            name: 'Administrador General Éxodo',
            email: ADMIN_EMAIL,
            passwordHash: ADMIN_PASSWORD_HASH,
            role: 'Administrador',
            provider: 'local',
            authProvider: 'local',
            googleId: null,
            googleOauthDisabled: true,
            billing: null
        };
    }

    const users = readJsonArray(USERS_FILE, []);
    return users.find(u => String(u.email || '').toLowerCase() === cleanEmail) || null;
}

async function saveOrUpdateUser(userObj) {
    const billing = normalizeBilling(userObj.billing);
    const resolvedId = ensureValidUuid(userObj.id);
    const resolvedName = String(userObj.name || userObj.fullName || 'Cliente').trim();
    const resolvedEmail = String(userObj.email || '').trim().toLowerCase();
    const resolvedRole = isAdminRole(userObj.role)
        ? String(userObj.role).trim()
        : (String(userObj.role || '').trim() || DEFAULT_PUBLIC_ROLE);
    const resolvedProvider = userObj.provider || userObj.authProvider || 'local';
    const resolvedAvatar = userObj.avatarUrl || userObj.picture || null;

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        try {
            const { rows } = await dbPool.query(
                `INSERT INTO public.users (
                    id,
                    name,
                    full_name,
                    email,
                    password_hash,
                    role,
                    auth_provider,
                    google_id,
                    google_oauth_disabled,
                    billing_name,
                    rfc,
                    billing_razon_social,
                    billing_rfc,
                    billing_email,
                    billing_address,
                    billing_fiscal_address,
                    billing_postal_code,
                    billing,
                    created_at,
                    updated_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9,
                    $10, $11, $12, $13, $14, $15, $16, $17, $18,
                    NOW(), NOW()
                )
                ON CONFLICT (email) DO UPDATE SET
                    name = EXCLUDED.name,
                    full_name = EXCLUDED.full_name,
                    password_hash = COALESCE(public.users.password_hash, EXCLUDED.password_hash),
                    auth_provider = COALESCE(public.users.auth_provider, EXCLUDED.auth_provider),
                    google_id = COALESCE(public.users.google_id, EXCLUDED.google_id),
                    billing_name = COALESCE(EXCLUDED.billing_name, public.users.billing_name),
                    rfc = COALESCE(EXCLUDED.rfc, public.users.rfc),
                    billing_razon_social = COALESCE(EXCLUDED.billing_razon_social, public.users.billing_razon_social),
                    billing_rfc = COALESCE(EXCLUDED.billing_rfc, public.users.billing_rfc),
                    billing_email = COALESCE(EXCLUDED.billing_email, public.users.billing_email),
                    billing_address = COALESCE(EXCLUDED.billing_address, public.users.billing_address),
                    billing_fiscal_address = COALESCE(EXCLUDED.billing_fiscal_address, public.users.billing_fiscal_address),
                    billing_postal_code = COALESCE(EXCLUDED.billing_postal_code, public.users.billing_postal_code),
                    billing = COALESCE(EXCLUDED.billing, public.users.billing),
                    updated_at = NOW()
                RETURNING *`,
                [
                    resolvedId,
                    resolvedName,
                    resolvedName,
                    resolvedEmail,
                    userObj.passwordHash || null,
                    resolvedRole,
                    resolvedProvider,
                    userObj.googleId || null,
                    Boolean(userObj.googleOauthDisabled),
                    billing ? billing.razonSocial : null,
                    billing ? billing.rfc : null,
                    billing ? billing.razonSocial : null,
                    billing ? billing.rfc : null,
                    billing ? billing.billingEmail : null,
                    billing ? billing.fiscalAddress : null,
                    billing ? billing.fiscalAddress : null,
                    billing ? billing.postalCode : null,
                    billing ? JSON.stringify(billing) : null
                ]
            );

            if (!rows || rows.length === 0) {
                throw new Error('Supabase no devolvió el registro del usuario tras el INSERT/UPSERT.');
            }

            return mapUserRowFromDb(rows[0]);
        } catch (err) {
            console.error('[Supabase Auth Error] Falló la persistencia en public.users:', err);
            throw err;
        }
    }

    // Fallback local únicamente si DATABASE_URL no está configurada
    const recordToSave = {
        ...userObj,
        id: resolvedId,
        name: resolvedName,
        email: resolvedEmail,
        role: resolvedRole,
        provider: resolvedProvider,
        authProvider: resolvedProvider,
        avatarUrl: resolvedAvatar,
        billing
    };

    if (!IS_SERVERLESS) {
        const users = readJsonArray(USERS_FILE, []);
        const idx = users.findIndex(u => String(u.email || '').toLowerCase() === resolvedEmail);
        if (idx === -1) {
            users.push(recordToSave);
        } else {
            users[idx] = { ...users[idx], ...recordToSave };
        }
        writeJsonArray(USERS_FILE, users);
    }

    return recordToSave;
}

async function generateUniqueOrderFolio() {
    for (let attempt = 0; attempt < 15; attempt++) {
        const randomDigits = Math.floor(1000 + Math.random() * 9000);
        const candidate = `AH-2026-${randomDigits}`;

        if (dbPool) {
            try {
                await ensureDbReady();
                const { rows } = await dbPool.query(
                    'SELECT 1 FROM public.orders WHERE UPPER(folio) = UPPER($1) LIMIT 1',
                    [candidate]
                );
                if (rows.length === 0) return candidate;
                continue;
            } catch (err) {
                console.error('[Supabase generateUniqueOrderFolio Error]:', err.message);
            }
        }

        const existingOrders = readJsonArray(ORDERS_FILE, []);
        if (!existingOrders.some(o => (o.folio || o.orderId) === candidate)) {
            return candidate;
        }
    }
    return `AH-2026-${Date.now().toString().slice(-4)}`;
}

async function listOrdersFromStore() {
    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.orders ORDER BY created_at DESC, id DESC'
            );
            return rows.map(mapOrderRowToRecord);
        } catch (err) {
            console.error('[Supabase listOrdersFromStore Error]:', err.message);
        }
    }
    const localOrders = readJsonArray(ORDERS_FILE, []);
    return localOrders
        .map(mapOrderRowToRecord)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

async function getOrderFromStore(idOrFolio) {
    const lookup = String(idOrFolio || '').trim();
    if (!lookup) return null;

    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.orders WHERE id::text = $1::text OR UPPER(folio::text) = UPPER($1::text) LIMIT 1',
                [lookup]
            );
            if (rows.length > 0) return mapOrderRowToRecord(rows[0]);
        } catch (err) {
            console.error('[Supabase getOrderFromStore Error]:', err.message);
        }
    }

    const localOrders = readJsonArray(ORDERS_FILE, []);
    const found = localOrders.find(
        o =>
            String(o.folio || o.orderId || '').toUpperCase() === lookup.toUpperCase() ||
            String(o.id || '') === lookup
    );
    return found ? mapOrderRowToRecord(found) : null;
}

async function insertOrderIntoStore(orderRecord) {
    const normalized = mapOrderRowToRecord(orderRecord);

    if (dbPool) {
        try {
            const cols = await ensureOrdersSchemaReady();
            const hasStatusCol = !cols || cols.has('status');
            const insertSql = hasStatusCol
                ? `INSERT INTO public.orders (
                    folio, customer_name, customer_email, customer_role, billing, items,
                    subtotal, discount, tax, total, coupon_code,
                    payment_method, payment_status, payment_details, production_stage, status, created_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11,
                    $12, $13, $14, $15::text, $16::text, $17
                ) RETURNING *`
                : `INSERT INTO public.orders (
                    folio, customer_name, customer_email, customer_role, billing, items,
                    subtotal, discount, tax, total, coupon_code,
                    payment_method, payment_status, payment_details, production_stage, created_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6,
                    $7, $8, $9, $10, $11,
                    $12, $13, $14, $15::text, $16
                ) RETURNING *`;
            const insertParams = hasStatusCol
                ? [
                      normalized.folio,
                      normalized.customer_name,
                      normalized.customer_email,
                      normalized.user.role || 'Cliente',
                      normalized.billing ? JSON.stringify(normalized.billing) : null,
                      JSON.stringify(normalized.items),
                      normalized.subtotal,
                      normalized.discount,
                      normalized.tax,
                      normalized.total,
                      normalized.coupon_code,
                      normalized.payment_method,
                      normalized.payment_status,
                      JSON.stringify(normalized.payment),
                      normalized.production_stage,
                      normalized.production_stage,
                      normalized.createdAt
                  ]
                : [
                      normalized.folio,
                      normalized.customer_name,
                      normalized.customer_email,
                      normalized.user.role || 'Cliente',
                      normalized.billing ? JSON.stringify(normalized.billing) : null,
                      JSON.stringify(normalized.items),
                      normalized.subtotal,
                      normalized.discount,
                      normalized.tax,
                      normalized.total,
                      normalized.coupon_code,
                      normalized.payment_method,
                      normalized.payment_status,
                      JSON.stringify(normalized.payment),
                      normalized.production_stage,
                      normalized.createdAt
                  ];
            const { rows } = await dbPool.query(insertSql, insertParams);
            if (rows.length > 0) {
                return mapOrderRowToRecord(rows[0]);
            }
        } catch (err) {
            console.error('[Supabase insertOrderIntoStore Error]:', err.message);
            if (IS_SERVERLESS) throw err;
        }
    }

    if (!IS_SERVERLESS && !dbPool) {
        const existingOrders = readJsonArray(ORDERS_FILE, []);
        existingOrders.unshift(normalized);
        writeJsonArray(ORDERS_FILE, existingOrders);
    }
    return normalized;
}

async function updateOrderPaymentInStore(idOrFolio, paymentStatus, paymentPatch = {}) {
    const lookup = String(idOrFolio || '').trim();
    if (!lookup) return null;

    const existing = await getOrderFromStore(lookup);
    const mergedPayment = {
        ...(existing ? existing.payment : {}),
        ...paymentPatch,
        status: paymentStatus
    };

    let updatedOrder = null;

    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                `UPDATE public.orders
                 SET payment_status = $1::text,
                     payment_details = $2,
                     updated_at = NOW()
                 WHERE id::text = $3::text OR UPPER(folio::text) = UPPER($3::text)
                 RETURNING *`,
                [paymentStatus, JSON.stringify(mergedPayment), lookup]
            );
            if (rows.length > 0) {
                updatedOrder = mapOrderRowToRecord(rows[0]);
            }
        } catch (err) {
            console.error('[Supabase updateOrderPaymentInStore Error]:', err.message);
        }
    }

    if (!IS_SERVERLESS) {
        const localOrders = readJsonArray(ORDERS_FILE, []);
        const idx = localOrders.findIndex(
            o =>
                String(o.folio || o.orderId || '').toUpperCase() === lookup.toUpperCase() ||
                String(o.id || '') === lookup
        );
        if (idx !== -1) {
            localOrders[idx].payment_status = paymentStatus;
            localOrders[idx].payment = {
                ...(localOrders[idx].payment || {}),
                ...mergedPayment
            };
            writeJsonArray(ORDERS_FILE, localOrders);
            if (!updatedOrder) {
                updatedOrder = mapOrderRowToRecord(localOrders[idx]);
            }
        }
    }

    return updatedOrder;
}

async function listOrdersByCustomerEmailFromStore(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return [];

    if (dbPool) {
        try {
            await ensureOrdersSchemaReady();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.orders WHERE LOWER(customer_email) = LOWER($1) ORDER BY created_at DESC, id DESC',
                [cleanEmail]
            );
            return rows.map(mapOrderRowToRecord);
        } catch (err) {
            console.error('[Supabase listOrdersByCustomerEmailFromStore Error]:', err.message);
        }
    }

    const localOrders = readJsonArray(ORDERS_FILE, []);
    return localOrders
        .map(mapOrderRowToRecord)
        .filter(o => String(o.customer_email || o.user?.email || '').trim().toLowerCase() === cleanEmail)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

async function listAllUsersFromStore() {
    if (IS_SUPABASE_CONFIGURED && dbPool) {
        const { rows } = await dbPool.query(
            `SELECT id, name, full_name, email, role, provider, auth_provider, avatar_url, created_at, updated_at
             FROM public.users
             ORDER BY created_at DESC, name ASC`
        );
        return rows.map(r => {
            const safe = sanitizeUser(mapUserRowFromDb(r));
            return {
                ...safe,
                created_at: r.created_at ? new Date(r.created_at).toISOString() : safe.createdAt
            };
        });
    }
    return readJsonArray(USERS_FILE, []).map(u => {
        const safe = sanitizeUser(u);
        return {
            ...safe,
            created_at: safe.createdAt || null
        };
    });
}

async function updateUserRoleInStore(userId, targetRole, actorUser = null) {
    const cleanId = String(userId || '').trim();
    const canonicalRole = toCanonicalRole(targetRole);

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        const { rows: existingRows } = await dbPool.query(
            'SELECT id, name, full_name, email, role, provider, auth_provider, google_id, google_oauth_disabled, created_at, updated_at FROM public.users WHERE id::text = $1::text LIMIT 1',
            [cleanId]
        );
        if (existingRows.length === 0) {
            return { ok: false, status: 404, error: 'Usuario no encontrado en Supabase.' };
        }
        const existingUser = mapUserRowFromDb(existingRows[0]);
        if (
            actorUser &&
            !isAdminRole(canonicalRole) &&
            (String(existingUser.id) === String(actorUser.id) ||
                String(existingUser.email || '').toLowerCase() === String(actorUser.email || '').toLowerCase())
        ) {
            return {
                ok: false,
                status: 400,
                error: 'No puedes quitarte tu propio rol de Administrador desde tu sesión actual.'
            };
        }
        if (isReservedAdminEmail(existingUser.email) && !isAdminRole(canonicalRole)) {
            return {
                ok: false,
                status: 403,
                error: 'No es posible degradar el rol de la cuenta principal de Administrador.'
            };
        }
        if (isAdminRole(canonicalRole) && (existingUser.authProvider === 'google' || existingUser.googleId)) {
            return {
                ok: false,
                status: 400,
                error: 'Por política de seguridad, una cuenta vinculada a Google OAuth no puede asignarse al rol Administrador.'
            };
        }

        const googleDisabled = isAdminRole(canonicalRole) ? true : Boolean(existingUser.googleOauthDisabled);
        const updateRes = await dbPool.query(
            `UPDATE public.users
             SET role = $1::text,
                 google_oauth_disabled = $2::boolean,
                 updated_at = NOW()
             WHERE id::text = $3::text
             RETURNING id, name, full_name, email, role, provider, auth_provider, avatar_url, created_at, updated_at`,
            [canonicalRole, googleDisabled, cleanId]
        );
        if (updateRes.rowCount === 0 || !updateRes.rows.length) {
            return { ok: false, status: 404, error: 'Usuario no encontrado en base de datos.' };
        }
        return {
            ok: true,
            user: sanitizeUser(mapUserRowFromDb(updateRes.rows[0]))
        };
    }

    const users = readJsonArray(USERS_FILE, []);
    const idx = users.findIndex(u => String(u.id) === cleanId);
    if (idx === -1) {
        return { ok: false, status: 404, error: 'Usuario no encontrado.' };
    }
    if (
        actorUser &&
        !isAdminRole(canonicalRole) &&
        (String(users[idx].id) === String(actorUser.id) ||
            String(users[idx].email || '').toLowerCase() === String(actorUser.email || '').toLowerCase())
    ) {
        return { ok: false, status: 400, error: 'No puedes quitarte tu propio rol de Administrador desde tu sesión actual.' };
    }
    if (isReservedAdminEmail(users[idx].email) && !isAdminRole(canonicalRole)) {
        return { ok: false, status: 403, error: 'No es posible degradar el rol de la cuenta principal de Administrador.' };
    }
    users[idx].role = canonicalRole;
    users[idx].updatedAt = new Date().toISOString();
    writeJsonArray(USERS_FILE, users);
    return { ok: true, user: sanitizeUser(users[idx]) };
}

async function updateUserPasswordInStore(userId, newPlainPassword) {
    const cleanId = String(userId || '').trim();
    const newHash = hashPassword(String(newPlainPassword));

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        const result = await dbPool.query(
            `UPDATE public.users
             SET password_hash = $1::text,
                 updated_at = NOW()
             WHERE id::text = $2::text
             RETURNING id, name, full_name, email, role, provider, auth_provider, created_at, updated_at`,
            [newHash, cleanId]
        );
        if (result.rowCount === 0 || !result.rows.length) {
            return { ok: false, status: 404, error: 'Usuario no encontrado en base de datos.' };
        }
        return {
            ok: true,
            user: sanitizeUser(mapUserRowFromDb(result.rows[0]))
        };
    }

    const users = readJsonArray(USERS_FILE, []);
    const idx = users.findIndex(u => String(u.id) === cleanId);
    if (idx === -1) {
        return { ok: false, status: 404, error: 'Usuario no encontrado.' };
    }
    users[idx].passwordHash = newHash;
    users[idx].updatedAt = new Date().toISOString();
    writeJsonArray(USERS_FILE, users);
    return { ok: true, user: sanitizeUser(users[idx]) };
}

async function updateOrderStageInStore(idOrFolio, newStage) {
    const lookup = String(idOrFolio || '').trim();
    const canonicalStage = normalizeProductionStage(newStage);
    let updatedOrder = null;

    if (dbPool) {
        const executeStageUpdate = async (forceRefresh = false) => {
            const cols = await ensureOrdersSchemaReady(forceRefresh);
            const setParts = [];
            const params = [];
            const shouldMarkPaid = stripAccents(canonicalStage).toLowerCase() !== 'cotizacion';

            if (!cols || cols.has('production_stage')) {
                params.push(canonicalStage);
                setParts.push(`production_stage = $${params.length}::text`);
            }
            if (cols && cols.has('status')) {
                params.push(canonicalStage);
                setParts.push(`status = $${params.length}::text`);
            }
            if (setParts.length === 0) {
                // Fallback seguro si no se pudieron inspeccionar columnas
                params.push(canonicalStage);
                setParts.push(`production_stage = $${params.length}::text`);
            }
            // Al salir de Cotización, marcar automáticamente el pago como PAGADO dentro del mismo UPDATE
            if (shouldMarkPaid && (!cols || cols.has('payment_status'))) {
                params.push('PAGADO');
                setParts.push(`payment_status = $${params.length}::text`);
            }
            if (!cols || cols.has('updated_at')) {
                setParts.push('updated_at = NOW()');
            }

            params.push(lookup);
            const lookupIdx = params.length;
            const whereClause = !cols || cols.has('folio')
                ? `id::text = $${lookupIdx}::text OR UPPER(folio::text) = UPPER($${lookupIdx}::text)`
                : `id::text = $${lookupIdx}::text`;

            const sql = `UPDATE public.orders SET ${setParts.join(', ')} WHERE ${whereClause} RETURNING *`;
            const { rows } = await dbPool.query(sql, params);
            return rows;
        };

        try {
            let rows;
            try {
                rows = await executeStageUpdate(false);
            } catch (firstErr) {
                // Reintento automático si había un constraint CHECK antiguo (23514) o columna desfasada (42703)
                if (firstErr.code === '23514' || firstErr.code === '42703') {
                    console.warn('[Supabase updateOrderStageInStore Retry]:', firstErr.code, firstErr.message);
                    rows = await executeStageUpdate(true);
                } else {
                    throw firstErr;
                }
            }
            if (rows && rows.length > 0) {
                updatedOrder = mapOrderRowToRecord(rows[0]);
            }
        } catch (err) {
            console.error('[Supabase updateOrderStageInStore Error]:', {
                lookup,
                canonicalStage,
                message: err.message,
                code: err.code,
                constraint: err.constraint,
                detail: err.detail
            });
            throw err;
        }
    }

    if (!IS_SERVERLESS && !dbPool) {
        const localOrders = readJsonArray(ORDERS_FILE, []);
        const idx = localOrders.findIndex(
            o =>
                String(o.folio || o.orderId || '').toUpperCase() === lookup.toUpperCase() ||
                String(o.id || '') === lookup
        );
        if (idx !== -1) {
            localOrders[idx].status = canonicalStage;
            localOrders[idx].production_stage = canonicalStage;
            if (stripAccents(canonicalStage).toLowerCase() !== 'cotizacion') {
                localOrders[idx].payment_status = 'PAGADO';
                if (localOrders[idx].payment) localOrders[idx].payment.status = 'PAGADO';
            }
            localOrders[idx].updated_at = new Date().toISOString();
            writeJsonArray(ORDERS_FILE, localOrders);
            if (!updatedOrder) {
                updatedOrder = mapOrderRowToRecord(localOrders[idx]);
            }
        }
    }

    return updatedOrder;
}

async function listCouponsFromStore() {
    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.coupons ORDER BY created_at ASC, code ASC'
            );
            if (rows.length > 0) {
                return rows.map(mapCouponRowToRecord);
            }
        } catch (err) {
            console.error('[Supabase listCouponsFromStore Error]:', err.message);
        }
    }
    return readJsonArray(COUPONS_FILE, DEFAULT_COUPONS).map(mapCouponRowToRecord);
}

async function getCouponFromStore(codeInput) {
    const normalizedCode = String(codeInput || '').trim().toUpperCase();
    if (!normalizedCode) return null;

    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.coupons WHERE UPPER(code) = UPPER($1) LIMIT 1',
                [normalizedCode]
            );
            if (rows.length > 0) {
                return mapCouponRowToRecord(rows[0]);
            }
            return null;
        } catch (err) {
            console.error('[Supabase getCouponFromStore Error]:', err.message);
        }
    }

    const coupons = readJsonArray(COUPONS_FILE, DEFAULT_COUPONS).map(mapCouponRowToRecord);
    return coupons.find(c => c.code === normalizedCode) || null;
}

async function createCouponInStore({ code, discountType, discountValue, minSubtotal, description }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const type = discountType === 'fixed' ? 'fixed' : 'percentage';
    const val = Number(discountValue) || 0;
    const minSub = Number(minSubtotal) || 0;
    const expiresAt = '2027-12-31T23:59:59.000Z';
    const desc = String(description || '').trim();

    if (dbPool) {
        try {
            await ensureDbReady();
            const { rows } = await dbPool.query(
                `INSERT INTO public.coupons (
                    code, discount_type, discount_value, min_subtotal, active, expires_at, description
                ) VALUES ($1, $2, $3, $4, TRUE, $5, $6)
                ON CONFLICT (code) DO UPDATE SET
                    discount_type = EXCLUDED.discount_type,
                    discount_value = EXCLUDED.discount_value,
                    min_subtotal = EXCLUDED.min_subtotal,
                    active = TRUE,
                    description = EXCLUDED.description,
                    updated_at = NOW()
                RETURNING *`,
                [cleanCode, type, val, minSub, expiresAt, desc]
            );
            if (rows.length > 0) {
                const record = mapCouponRowToRecord(rows[0]);
                if (!IS_SERVERLESS) {
                    const local = readJsonArray(COUPONS_FILE, DEFAULT_COUPONS).filter(c => String(c.code).toUpperCase() !== cleanCode);
                    local.push(record);
                    writeJsonArray(COUPONS_FILE, local);
                }
                return record;
            }
        } catch (err) {
            console.error('[Supabase createCouponInStore Error]:', err.message);
        }
    }

    const newCoupon = mapCouponRowToRecord({
        code: cleanCode,
        discount_type: type,
        discount_value: val,
        min_subtotal: minSub,
        active: true,
        expires_at: expiresAt,
        description: desc
    });

    if (!IS_SERVERLESS) {
        const coupons = readJsonArray(COUPONS_FILE, DEFAULT_COUPONS).filter(c => String(c.code).toUpperCase() !== cleanCode);
        coupons.push(newCoupon);
        writeJsonArray(COUPONS_FILE, coupons);
    }
    return newCoupon;
}

async function deleteCouponFromStore(codeInput) {
    const cleanCode = String(codeInput || '').trim().toUpperCase();
    if (!cleanCode) return false;

    if (dbPool) {
        try {
            await ensureDbReady();
            await dbPool.query('DELETE FROM public.coupons WHERE UPPER(code) = UPPER($1)', [cleanCode]);
        } catch (err) {
            console.error('[Supabase deleteCouponFromStore Error]:', err.message);
        }
    }

    if (!IS_SERVERLESS) {
        const coupons = readJsonArray(COUPONS_FILE, DEFAULT_COUPONS).filter(
            c => String(c.code).toUpperCase() !== cleanCode
        );
        writeJsonArray(COUPONS_FILE, coupons);
    }
    return true;
}

async function evaluateCoupon(codeInput, subtotal) {
    const normalizedCode = String(codeInput || '').trim().toUpperCase();
    if (!normalizedCode) {
        return { valid: false, status: 400, error: 'Ingresa un código de cupón.' };
    }

    const coupon = await getCouponFromStore(normalizedCode);

    if (!coupon) {
        return { valid: false, status: 404, error: `El cupón "${normalizedCode}" no existe.` };
    }
    if (!coupon.active) {
        return { valid: false, status: 400, error: `El cupón "${normalizedCode}" está inactivo.` };
    }
    if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now()) {
        return { valid: false, status: 400, error: `El cupón "${normalizedCode}" ha expirado.` };
    }
    const numericSubtotal = Number(subtotal) || 0;
    if (coupon.minSubtotal && numericSubtotal < coupon.minSubtotal) {
        return {
            valid: false,
            status: 400,
            error: `El cupón "${normalizedCode}" requiere un subtotal mínimo de $${coupon.minSubtotal.toLocaleString()} MXN.`
        };
    }

    let discountAmount = 0;
    if (coupon.discount_type === 'percentage') {
        discountAmount = Math.round((numericSubtotal * (Number(coupon.discount_value) / 100)) * 100) / 100;
    } else {
        discountAmount = Math.min(numericSubtotal, Number(coupon.discount_value) || 0);
    }

    return {
        valid: true,
        status: 200,
        coupon: {
            code: coupon.code,
            discount_type: coupon.discount_type,
            type: coupon.discount_type,
            discount_value: coupon.discount_value,
            value: coupon.discount_value,
            minSubtotal: coupon.minSubtotal,
            description: coupon.description,
            expiresAt: coupon.expiresAt
        },
        discountAmount
    };
}

// ============================================================================
// MIDDLEWARES DE AUTENTICACIÓN Y CONTROL DE ACCESO POR ROL
// ============================================================================
function requireAuth(req, res, next) {
    const token = extractTokenFromRequest(req);
    const decoded = verifySessionToken(token);
    if (!decoded) {
        return res.status(401).json({
            success: false,
            error: 'Sesión no válida o expirada. Inicia sesión nuevamente.'
        });
    }
    req.authUser = decoded;
    next();
}

function requireRole(allowedRoles = []) {
    const allowedKeys = allowedRoles.map(normalizeRoleKey);
    return (req, res, next) => {
        const token = extractTokenFromRequest(req);
        const decoded = req.authUser || verifySessionToken(token);
        if (!decoded) {
            return res.status(401).json({
                success: false,
                error: 'Sesión no válida o expirada. Inicia sesión nuevamente.'
            });
        }

        const userRoleKey = normalizeRoleKey(decoded.role);
        if (userRoleKey === 'administrador' && decoded.authProvider === 'google') {
            return res.status(403).json({
                success: false,
                error: 'Acceso denegado. El rol Administrador está aislado de Google OAuth.'
            });
        }

        if (!allowedKeys.includes(userRoleKey)) {
            return res.status(403).json({
                success: false,
                error: 'No tienes permisos suficientes para esta operación.'
            });
        }

        req.authUser = decoded;
        next();
    };
}

function requireAdmin(req, res, next) {
    return requireRole(['Administrador'])(req, res, next);
}

// Middlewares globales
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Servir archivos estáticos del frontend
app.use('/home', express.static(path.join(__dirname, '../home')));
app.use('/login', express.static(path.join(__dirname, '../login')));
app.use('/Models', express.static(path.join(__dirname, '../Models')));
app.use('/footer', express.static(path.join(__dirname, '../footer')));
app.use('/assets', express.static(path.join(__dirname, '../assets')));
app.use('/api/uploads', express.static(UPLOADS_DIR));

app.get('/', (req, res) => {
    res.redirect('/home/index.html');
});

// ============================================================================
// SECCIÓN SUPERIOR API: SALUD, CONFIG, AUTH CLIENTES, PERFIL, CUPONES Y CHECKOUT
// ============================================================================

/**
 * 1. ENDPOINT DE SALUD DEL SERVIDOR Y VERIFICACIÓN DE CONEXIÓN A SUPABASE
 */
app.get('/api/health', async (req, res) => {
    let dbConnected = false;
    let dbError = null;
    if (dbPool) {
        try {
            await dbPool.query('SELECT 1');
            dbConnected = true;
        } catch (err) {
            dbError = err.message;
        }
    }

    res.status(200).json({
        status: 'ok',
        appUrl: APP_URL,
        serverless: IS_SERVERLESS,
        database: IS_SUPABASE_CONFIGURED ? 'supabase_postgresql' : 'local_json_fallback',
        databaseConnected: dbConnected,
        databaseError: dbError,
        mercadoPagoConfigured: IS_MP_CONFIGURED,
        mercadoPagoMode: getMercadoPagoMode(),
        timestamp: new Date().toISOString(),
        environment: process.env.NODE_ENV || 'development'
    });
});

/**
 * 1B. CONFIGURACIÓN PÚBLICA (Sin exponer jamás MP_ACCESS_TOKEN, MP_PUBLIC_KEY, DATABASE_URL ni credenciales administrativas)
 */
app.get('/api/config/public', (req, res) => {
    const isGoogleConfigured =
        Boolean(GOOGLE_CLIENT_ID) &&
        GOOGLE_CLIENT_ID !== 'TU_GOOGLE_CLIENT_ID.apps.googleusercontent.com';

    res.status(200).json({
        appUrl: APP_URL,
        googleClientId: isGoogleConfigured ? GOOGLE_CLIENT_ID : null,
        mercadoPagoEnabled: IS_MP_CONFIGURED,
        taxRate: TAX_RATE,
        roles: NON_ADMIN_ROLES,
        productionStages: PRODUCTION_STAGES
    });
});

/**
 * 2A. REGISTRO PÚBLICO DE CLIENTES (Ignora cualquier parámetro role y asigna siempre 'cliente')
 */
app.post('/api/auth/register', async (req, res) => {
    try {
        const { name, email, password, billing } = req.body || {};

        if (!name || !email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Nombre, correo electrónico y contraseña son obligatorios.'
            });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            return res.status(400).json({
                success: false,
                error: 'El formato del correo electrónico no es válido.'
            });
        }

        if (isReservedAdminEmail(normalizedEmail)) {
            return res.status(403).json({
                success: false,
                error: 'Este correo electrónico está reservado y no puede registrarse por esta vía.'
            });
        }

        if (String(password).length < 6) {
            return res.status(400).json({
                success: false,
                error: 'La contraseña debe tener al menos 6 caracteres.'
            });
        }

        const existing = await findUserByEmail(normalizedEmail);
        if (existing) {
            return res.status(400).json({
                success: false,
                error: 'Ya existe una cuenta registrada con ese correo electrónico.'
            });
        }

        // Todo registro público recibe siempre un UUID válido y el rol 'cliente' por defecto
        const newUser = {
            id: crypto.randomUUID(),
            name: String(name).trim(),
            email: normalizedEmail,
            passwordHash: hashPassword(String(password)),
            role: DEFAULT_PUBLIC_ROLE,
            provider: 'local',
            authProvider: 'local',
            googleId: null,
            avatarUrl: null,
            googleOauthDisabled: false,
            billing: normalizeBilling(billing),
            createdAt: new Date().toISOString()
        };

        const persistedUser = await saveOrUpdateUser(newUser);
        const safeUser = sanitizeUser(persistedUser);
        const token = createSessionToken(safeUser);

        return res.status(201).json({
            success: true,
            verified: true,
            token,
            user: safeUser
        });
    } catch (error) {
        console.error('[Supabase Auth Error] Error en POST /api/auth/register:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo registrar el usuario en la base de datos (Supabase).',
            details: error.message
        });
    }
});

/**
 * 2B. INICIO DE SESIÓN GENERAL CON CORREO Y CONTRASEÑA
 */
app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body || {};

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Ingresa correo electrónico y contraseña.'
            });
        }

        const user = await findUserByEmail(email);

        if (!user || !verifyPassword(String(password), user.passwordHash)) {
            return res.status(401).json({
                success: false,
                error: 'Correo o contraseña incorrectos.'
            });
        }

        const safeUser = sanitizeUser(user);
        const token = createSessionToken(safeUser);
        const userIsAdmin = isAdminRole(safeUser.role);
        const userIsStaff = isStaffRole(safeUser.role);

        if (userIsStaff && !(userIsAdmin && safeUser.authProvider === 'google')) {
            setAdminSessionCookie(res, token);
        } else {
            clearAdminSessionCookie(res);
        }

        return res.status(200).json({
            success: true,
            verified: true,
            isAdmin: userIsAdmin,
            isStaff: userIsStaff,
            token,
            user: safeUser
        });
    } catch (error) {
        console.error('[Supabase Auth Error] Error en POST /api/auth/login:', error);
        return res.status(500).json({
            success: false,
            error: 'Error al consultar las credenciales en la base de datos (Supabase).',
            details: error.message
        });
    }
});

/**
 * 2B-2. CIERRE DE SESIÓN GENERAL (Limpia cookie HttpOnly si existía)
 */
app.post('/api/auth/logout', (req, res) => {
    clearAdminSessionCookie(res);
    return res.status(200).json({
        success: true,
        message: 'Sesión cerrada correctamente.'
    });
});

/**
 * 2C. AUTENTICACIÓN REAL CON GOOGLE OAUTH 2.0 (Google Identity Services)
 * Valida idToken con googleClient.verifyIdToken, ignora cualquier role del body,
 * asigna siempre role = 'cliente' al crear usuarios y bloquea cuentas Administrador.
 */
app.post('/api/auth/google', async (req, res) => {
    try {
        const { credential, idToken: rawIdToken, googleJwt, email, billing } = req.body || {};
        const idToken = credential || rawIdToken || googleJwt;

        // Bloquear de inmediato cualquier intento que incluya el correo reservado de Administrador
        if (email && isReservedAdminEmail(email)) {
            return res.status(403).json({
                success: false,
                verified: false,
                error: 'La cuenta de Administrador está aislada y no permite inicio de sesión mediante Google OAuth.'
            });
        }

        if (!idToken) {
            return res.status(400).json({
                success: false,
                verified: false,
                error: 'No se recibió el ID Token de Google (credential).'
            });
        }

        const isPlaceholderClientId =
            !GOOGLE_CLIENT_ID ||
            GOOGLE_CLIENT_ID === 'TU_GOOGLE_CLIENT_ID.apps.googleusercontent.com';

        if (isPlaceholderClientId) {
            return res.status(503).json({
                success: false,
                verified: false,
                error: 'Google OAuth 2.0 no está configurado en el servidor (configura GOOGLE_CLIENT_ID en las variables de entorno).'
            });
        }

        let payload = null;
        try {
            const ticket = await googleClient.verifyIdToken({
                idToken: String(idToken),
                audience: GOOGLE_CLIENT_ID
            });
            payload = ticket.getPayload();
        } catch (tokenErr) {
            console.error('[Google OAuth Error] Token inválido o expirado:', tokenErr.message);
            return res.status(401).json({
                success: false,
                verified: false,
                error: 'Token de Google inválido o expirado.',
                details: tokenErr.message
            });
        }

        if (!payload || !payload.email) {
            return res.status(401).json({
                success: false,
                verified: false,
                error: 'El token de Google no contiene un correo electrónico verificado.'
            });
        }

        const resolvedEmail = String(payload.email).trim().toLowerCase();
        const resolvedName = String(payload.name || resolvedEmail.split('@')[0] || 'Cliente').trim();
        const picture = payload.picture || null;
        const sub = payload.sub || null;

        // REGLA CRÍTICA: Bloquear cualquier intento de usar Google OAuth con la cuenta de Administrador
        if (isReservedAdminEmail(resolvedEmail)) {
            return res.status(403).json({
                success: false,
                verified: false,
                error: 'La cuenta de Administrador está aislada y no permite inicio de sesión mediante Google OAuth.'
            });
        }

        let existingUser = await findUserByEmail(resolvedEmail);
        if (existingUser && (isAdminRole(existingUser.role) || existingUser.googleOauthDisabled)) {
            return res.status(403).json({
                success: false,
                verified: false,
                error: 'Esta cuenta tiene deshabilitado el acceso con Google OAuth.'
            });
        }

        const normalizedBilling = normalizeBilling(billing);

        if (!existingUser) {
            existingUser = {
                id: crypto.randomUUID(),
                name: resolvedName,
                email: resolvedEmail,
                passwordHash: null,
                role: DEFAULT_PUBLIC_ROLE,
                provider: 'google',
                authProvider: 'google',
                googleId: sub || `google_${Date.now()}`,
                avatarUrl: picture,
                googleOauthDisabled: false,
                billing: normalizedBilling,
                createdAt: new Date().toISOString()
            };
        } else {
            existingUser.name = existingUser.name || resolvedName;
            existingUser.googleId = existingUser.googleId || sub;
            existingUser.avatarUrl = picture || existingUser.avatarUrl || null;
            if (normalizedBilling) {
                existingUser.billing = normalizedBilling;
            }
        }

        const persistedUser = await saveOrUpdateUser(existingUser);

        const safeUser = {
            ...sanitizeUser(persistedUser),
            picture,
            sub
        };
        const sessionToken = createSessionToken(safeUser);

        return res.status(200).json({
            success: true,
            verified: true,
            mode: 'google_verified',
            token: sessionToken,
            user: safeUser
        });
    } catch (error) {
        console.error('[Supabase Auth Error] Error en POST /api/auth/google:', error);
        return res.status(500).json({
            success: false,
            verified: false,
            error: 'No se pudo guardar o verificar el usuario de Google en Supabase.',
            details: error.message
        });
    }
});

/**
 * 2D. PERFIL DEL USUARIO AUTENTICADO Y DATOS DE FACTURACIÓN (RF-03)
 * GET /api/user/profile y PUT /api/user/profile (+ alias /api/users/me)
 * Lee y actualiza: name, phone, address, rfc, razon_social, codigo_postal y regimen_fiscal
 * usando el ID del usuario autenticado en el token/sesión, con casts explícitos ::text.
 */
function formatUserProfileRow(row) {
    if (!row) return null;
    const billing = row.billing && typeof row.billing === 'object' ? row.billing : {};
    return {
        id: String(row.id),
        name: String(row.name || row.full_name || '').trim(),
        email: String(row.email || '').trim(),
        role: String(row.role || DEFAULT_PUBLIC_ROLE).trim(),
        phone: row.phone ? String(row.phone).trim() : '',
        address: row.address || row.billing_fiscal_address || row.billing_address || billing.fiscalAddress || '',
        rfc: String(row.rfc || row.billing_rfc || billing.rfc || '').trim().toUpperCase(),
        razon_social: String(row.razon_social || row.billing_razon_social || billing.razonSocial || '').trim(),
        codigo_postal: String(row.codigo_postal || row.billing_postal_code || billing.postalCode || '').trim(),
        regimen_fiscal: String(row.regimen_fiscal || billing.regimenFiscal || '').trim(),
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

app.get('/api/user/profile', requireAuth, async (req, res) => {
    try {
        const authId = String(req.authUser.id || '').trim();
        const authEmail = String(req.authUser.email || '').trim().toLowerCase();

        if (IS_SUPABASE_CONFIGURED && dbPool) {
            await ensureUserProfileColumnsReady();
            const { rows } = await dbPool.query(
                `SELECT * FROM public.users
                 WHERE id::text = $1::text OR LOWER(email::text) = LOWER($2::text)
                 LIMIT 1`,
                [authId, authEmail]
            );
            if (rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Usuario no encontrado en Supabase.' });
            }
            const profile = formatUserProfileRow(rows[0]);
            return res.status(200).json({
                success: true,
                profile,
                user: sanitizeUser(mapUserRowFromDb(rows[0]))
            });
        }

        const localUser = await findUserByEmail(authEmail);
        if (!localUser) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }
        return res.status(200).json({
            success: true,
            profile: formatUserProfileRow(localUser),
            user: sanitizeUser(localUser)
        });
    } catch (error) {
        console.error('[RF-03 GET /api/user/profile Error]:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'Error al consultar el perfil del usuario.'
        });
    }
});

app.put('/api/user/profile', requireAuth, async (req, res) => {
    try {
        const authId = String(req.authUser.id || '').trim();
        const authEmail = String(req.authUser.email || '').trim().toLowerCase();
        const body = req.body || {};

        const hasName = body.name !== undefined;
        const cleanName = hasName ? String(body.name || '').trim() : null;
        if (hasName && !cleanName) {
            return res.status(400).json({ success: false, error: 'El nombre no puede estar vacío.' });
        }

        const cleanPhone = body.phone !== undefined ? String(body.phone || '').trim() : undefined;
        if (cleanPhone && !/^[\d\s+\-()]{7,20}$/.test(cleanPhone)) {
            return res.status(400).json({
                success: false,
                error: 'El formato del teléfono no es válido (usa entre 7 y 20 dígitos/caracteres).'
            });
        }

        const cleanAddress = body.address !== undefined ? String(body.address || '').trim() : undefined;

        const cleanRfc = body.rfc !== undefined ? String(body.rfc || '').trim().toUpperCase() : undefined;
        if (cleanRfc && !/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(cleanRfc)) {
            return res.status(400).json({
                success: false,
                error: 'El RFC debe tener un formato válido de 12 o 13 caracteres (ej. XAXX010101000).'
            });
        }

        const cleanRazonSocial = body.razon_social !== undefined
            ? String(body.razon_social || '').trim()
            : (body.razonSocial !== undefined ? String(body.razonSocial || '').trim() : undefined);

        const cleanCodigoPostal = body.codigo_postal !== undefined
            ? String(body.codigo_postal || '').trim()
            : (body.postalCode !== undefined ? String(body.postalCode || '').trim() : undefined);
        if (cleanCodigoPostal && !/^\d{5}$/.test(cleanCodigoPostal)) {
            return res.status(400).json({
                success: false,
                error: 'El código postal debe tener exactamente 5 dígitos (ej. 87350).'
            });
        }

        const cleanRegimenFiscal = body.regimen_fiscal !== undefined
            ? String(body.regimen_fiscal || '').trim()
            : (body.regimenFiscal !== undefined ? String(body.regimenFiscal || '').trim() : undefined);

        if (IS_SUPABASE_CONFIGURED && dbPool) {
            await ensureUserProfileColumnsReady();
            const existingRes = await dbPool.query(
                `SELECT * FROM public.users
                 WHERE id::text = $1::text OR LOWER(email::text) = LOWER($2::text)
                 LIMIT 1`,
                [authId, authEmail]
            );
            if (existingRes.rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Usuario no encontrado en Supabase.' });
            }

            const curRow = existingRes.rows[0];
            const curProfile = formatUserProfileRow(curRow);
            const nextName = cleanName !== null ? cleanName : curProfile.name;
            const nextPhone = cleanPhone !== undefined ? (cleanPhone || null) : (curProfile.phone || null);
            const nextAddress = cleanAddress !== undefined ? (cleanAddress || null) : (curProfile.address || null);
            const nextRfc = cleanRfc !== undefined ? (cleanRfc || null) : (curProfile.rfc || null);
            const nextRazonSocial = cleanRazonSocial !== undefined ? (cleanRazonSocial || null) : (curProfile.razon_social || null);
            const nextCodigoPostal = cleanCodigoPostal !== undefined ? (cleanCodigoPostal || null) : (curProfile.codigo_postal || null);
            const nextRegimenFiscal = cleanRegimenFiscal !== undefined ? (cleanRegimenFiscal || null) : (curProfile.regimen_fiscal || null);

            const syncedBilling = (nextRazonSocial || nextRfc || nextCodigoPostal || nextAddress || nextRegimenFiscal)
                ? {
                      razonSocial: nextRazonSocial || '',
                      rfc: nextRfc || '',
                      billingEmail: curRow.billing_email || curRow.email,
                      fiscalAddress: nextAddress || '',
                      postalCode: nextCodigoPostal || '',
                      regimenFiscal: nextRegimenFiscal || ''
                  }
                : null;

            const { rows } = await dbPool.query(
                `UPDATE public.users
                 SET name = $1::text,
                     full_name = $2::text,
                     phone = $3::text,
                     address = $4::text,
                     rfc = $5::text,
                     razon_social = $6::text,
                     codigo_postal = $7::text,
                     regimen_fiscal = $8::text,
                     billing_razon_social = $9::text,
                     billing_rfc = $10::text,
                     billing_address = $11::text,
                     billing_fiscal_address = $12::text,
                     billing_postal_code = $13::text,
                     billing = $14::jsonb,
                     updated_at = NOW()
                 WHERE id::text = $15::text
                 RETURNING *`,
                [
                    nextName,
                    nextName,
                    nextPhone,
                    nextAddress,
                    nextRfc,
                    nextRazonSocial,
                    nextCodigoPostal,
                    nextRegimenFiscal,
                    nextRazonSocial,
                    nextRfc,
                    nextAddress,
                    nextAddress,
                    nextCodigoPostal,
                    syncedBilling ? JSON.stringify(syncedBilling) : null,
                    String(curRow.id)
                ]
            );

            const updatedRow = rows[0];
            const safeUser = sanitizeUser(mapUserRowFromDb(updatedRow));
            const refreshedToken = createSessionToken(safeUser);

            return res.status(200).json({
                success: true,
                profile: formatUserProfileRow(updatedRow),
                user: safeUser,
                token: refreshedToken,
                message: 'Perfil y datos de facturación actualizados correctamente.'
            });
        }

        const localUser = await findUserByEmail(authEmail);
        if (!localUser) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }
        if (cleanName !== null) localUser.name = cleanName;
        if (cleanPhone !== undefined) localUser.phone = cleanPhone;
        if (cleanAddress !== undefined) localUser.address = cleanAddress;
        if (cleanRfc !== undefined) localUser.rfc = cleanRfc;
        if (cleanRazonSocial !== undefined) localUser.razon_social = cleanRazonSocial;
        if (cleanCodigoPostal !== undefined) localUser.codigo_postal = cleanCodigoPostal;
        if (cleanRegimenFiscal !== undefined) localUser.regimen_fiscal = cleanRegimenFiscal;

        const persistedUser = await saveOrUpdateUser(localUser);
        const safeUser = sanitizeUser(persistedUser);
        return res.status(200).json({
            success: true,
            profile: formatUserProfileRow(localUser),
            user: safeUser,
            token: createSessionToken(safeUser),
            message: 'Perfil actualizado correctamente.'
        });
    } catch (error) {
        console.error('[RF-03 PUT /api/user/profile Error]:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudo actualizar el perfil en Supabase.'
        });
    }
});

app.get('/api/users/me', requireAuth, async (req, res) => {
    try {
        const user = await findUserByEmail(req.authUser.email);
        if (!user) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }
        return res.status(200).json({ success: true, user: sanitizeUser(user) });
    } catch (error) {
        console.error('[Supabase Auth Error] Error en GET /api/users/me:', error);
        return res.status(500).json({ success: false, error: 'Error al consultar el perfil en Supabase.' });
    }
});

app.put('/api/users/me', requireAuth, async (req, res) => {
    try {
        const { name, billing } = req.body || {};
        const user = await findUserByEmail(req.authUser.email);

        if (!user) {
            return res.status(404).json({ success: false, error: 'Usuario no encontrado.' });
        }

        if (name && String(name).trim()) {
            user.name = String(name).trim();
        }
        if (billing !== undefined) {
            user.billing = normalizeBilling(billing);
        }

        const persistedUser = await saveOrUpdateUser(user);
        const safeUser = sanitizeUser(persistedUser);
        const refreshedToken = createSessionToken(safeUser);

        return res.status(200).json({
            success: true,
            token: refreshedToken,
            user: safeUser
        });
    } catch (error) {
        console.error('[Supabase Auth Error] Error actualizando perfil en PUT /api/users/me:', error);
        return res.status(500).json({ success: false, error: 'No se pudo actualizar el perfil en Supabase.' });
    }
});

/**
 * 3. VALIDACIÓN DE CUPONES DE DESCUENTO EN SUPABASE (RF-13)
 */
app.post('/api/coupons/validate', async (req, res) => {
    try {
        const { code, subtotal } = req.body || {};
        const evaluation = await evaluateCoupon(code, subtotal);

        if (!evaluation.valid) {
            return res.status(evaluation.status).json({
                valid: false,
                error: evaluation.error
            });
        }

        return res.status(200).json({
            valid: true,
            coupon: evaluation.coupon,
            discountAmount: evaluation.discountAmount,
            message: `Cupón ${evaluation.coupon.code} aplicado: ${evaluation.coupon.description}`
        });
    } catch (error) {
        console.error('Error en POST /api/coupons/validate:', error);
        return res.status(500).json({
            valid: false,
            error: 'No se pudo validar el cupón en este momento.'
        });
    }
});

/**
 * Utilidad compartida para validar artículos del carrito, cupón en Supabase y totales en el servidor
 */
async function prepareValidatedOrderItemsAndPricing({ rawItems, couponCode, folio }) {
    const processedItems = [];
    let subtotal = 0;

    for (let idx = 0; idx < rawItems.length; idx++) {
        const item = rawItems[idx];

        if (!item || !item.garmentType || !item.garmentName || typeof (item.unitPrice ?? item.price) === 'undefined' || !item.fabricColor) {
            return {
                ok: false,
                status: 400,
                error: `Faltan datos obligatorios en el artículo #${idx + 1} del carrito.`
            };
        }

        const quantity = Math.max(1, parseInt(item.quantity, 10) || 1);
        const unitPrice = Number(item.unitPrice !== undefined ? item.unitPrice : item.price);
        if (Number.isNaN(unitPrice) || unitPrice < 0) {
            return {
                ok: false,
                status: 400,
                error: `El precio del artículo #${idx + 1} no es válido.`
            };
        }

        let savedImageRelativeUrl = item.embroideryImageUrl || null;
        if (item.embroideryDataUrl && typeof item.embroideryDataUrl === 'string') {
            const base64Match = item.embroideryDataUrl.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
            if (base64Match && base64Match[2]) {
                if (!IS_SERVERLESS) {
                    try {
                        const imageBuffer = Buffer.from(base64Match[2], 'base64');
                        const suffix = rawItems.length === 1 ? '' : `-${idx + 1}`;
                        const fileName = `${folio}${suffix}.png`;
                        const filePath = path.join(UPLOADS_DIR, fileName);
                        fs.writeFileSync(filePath, imageBuffer);
                        savedImageRelativeUrl = `/api/uploads/${fileName}`;
                    } catch (_) {
                        savedImageRelativeUrl = item.embroideryDataUrl;
                    }
                } else {
                    savedImageRelativeUrl = item.embroideryDataUrl;
                }
            }
        }

        const lineTotal = Math.round(unitPrice * quantity * 100) / 100;
        subtotal += lineTotal;

        processedItems.push({
            itemIndex: idx + 1,
            garmentType: item.garmentType,
            garmentName: item.garmentName,
            technique: item.technique || 'embroidery',
            techniqueName: item.techniqueName || 'Bordado 3D de Alta Precisión',
            unitPrice,
            price: unitPrice,
            quantity,
            lineTotal,
            fabricColor: item.fabricColor,
            fabricColorName: item.fabricColorName || null,
            logoX: Number(item.logoX ?? 0.22),
            logoY: Number(item.logoY ?? 0.20),
            logoScale: Number(item.logoScale ?? 0.26),
            stitchDensity: Number(item.stitchDensity ?? 3),
            stitchCount: Number(item.stitchCount ?? 4200),
            printAreaCm2: item.printAreaCm2 ? Number(item.printAreaCm2) : null,
            embroideryImageUrl: savedImageRelativeUrl
        });
    }

    subtotal = Math.round(subtotal * 100) / 100;

    let appliedCoupon = null;
    let discount = 0;
    if (couponCode) {
        const couponResult = await evaluateCoupon(couponCode, subtotal);
        if (!couponResult.valid) {
            return {
                ok: false,
                status: couponResult.status,
                error: couponResult.error
            };
        }
        appliedCoupon = couponResult.coupon;
        discount = couponResult.discountAmount;
    }

    const taxableBase = Math.max(0, subtotal - discount);
    const tax = Math.round(taxableBase * TAX_RATE * 100) / 100;
    const total = Math.round((taxableBase + tax) * 100) / 100;

    return {
        ok: true,
        processedItems,
        subtotal,
        discount,
        tax,
        total,
        appliedCoupon
    };
}

function resolveDynamicAppUrl(req) {
    if (process.env.APP_URL && String(process.env.APP_URL).trim()) {
        return String(process.env.APP_URL).trim().replace(/\/+$/, '');
    }
    const originHeader = req.headers.origin;
    if (originHeader && /^https?:\/\//i.test(originHeader)) {
        return originHeader.replace(/\/+$/, '');
    }
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    return `${proto}://${host}`.replace(/\/+$/, '');
}

/**
 * 4. REGISTRO DE PEDIDOS EN SUPABASE (POST /api/orders)
 */
app.post('/api/orders', async (req, res) => {
    try {
        const { user, items, order, billing, payment, couponCode, createdAt } = req.body || {};

        if (!user || !user.name || !user.email) {
            return res.status(400).json({
                success: false,
                error: 'Faltan los datos del usuario autenticado (user.name, user.email).'
            });
        }

        const rawItems = Array.isArray(items) && items.length > 0
            ? items
            : (order ? [order] : []);

        if (rawItems.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'El carrito está vacío. Agrega al menos un artículo para confirmar la orden.'
            });
        }

        const rawMethod = (payment && payment.method) || req.body?.payment_method || req.body?.paymentMethod || 'Pago en sucursal';
        const resolvedMethod = normalizePaymentMethod(rawMethod);
        if (!resolvedMethod) {
            return res.status(400).json({
                success: false,
                error: `Método de pago no soportado: "${rawMethod}". Métodos permitidos: Pago en sucursal, Mercado Pago, SPEI, PayPal.`
            });
        }

        const paymentMethod = resolvedMethod.method;

        const folio = await generateUniqueOrderFolio();
        const validation = await prepareValidatedOrderItemsAndPricing({
            rawItems,
            couponCode,
            folio
        });

        if (!validation.ok) {
            return res.status(validation.status).json({
                success: false,
                error: validation.error
            });
        }

        const { processedItems, subtotal, discount, tax, total, appliedCoupon } = validation;

        const rawProvidedPayStatus = (payment && payment.status) ? String(payment.status).trim() : '';
        // Para 'Pago en sucursal', garantizar siempre payment_status = 'PENDIENTE_SUCURSAL' en creación
        const resolvedPayStatus = paymentMethod === 'Pago en sucursal'
            ? 'PENDIENTE_SUCURSAL'
            : (rawProvidedPayStatus
                  ? (isPaidPaymentStatus(rawProvidedPayStatus) ? 'PAGADO' : rawProvidedPayStatus)
                  : resolvedMethod.defaultStatus);

        const sanitizedPayment = {
            method: paymentMethod,
            methodLabel: (payment && payment.methodLabel) ? String(payment.methodLabel) : resolvedMethod.methodLabel,
            status: resolvedPayStatus,
            reference: (payment && payment.reference)
                ? String(payment.reference)
                : (paymentMethod === 'Pago en sucursal' ? `SUCURSAL-${folio}` : `REF-${folio}`),
            cardLast4: (paymentMethod === 'card' && payment && payment.cardLast4) ? String(payment.cardLast4).slice(-4) : null,
            cardHolder: (paymentMethod === 'card' && payment && payment.cardHolder) ? String(payment.cardHolder).trim() : null,
            paypalEmail: (paymentMethod === 'PayPal' && payment && payment.paypalEmail) ? String(payment.paypalEmail).trim() : null
        };

        const normalizedBilling = normalizeBilling(billing);
        const orderTimestamp = createdAt || new Date().toISOString();

        const savedOrder = await insertOrderIntoStore({
            folio,
            orderId: folio,
            createdAt: orderTimestamp,
            production_stage: 'Cotización',
            status: 'Cotización',
            customer_name: user.name,
            customer_email: user.email,
            user: {
                name: user.name,
                email: user.email,
                role: VALID_ROLES.includes(user.role) ? user.role : 'Cliente'
            },
            billing: normalizedBilling,
            items: processedItems,
            order: processedItems[0],
            subtotal,
            discount,
            tax,
            total,
            coupon_code: appliedCoupon ? appliedCoupon.code : null,
            pricing: {
                subtotal,
                discount,
                taxRate: TAX_RATE,
                tax,
                total,
                currency: 'MXN',
                coupon: appliedCoupon
            },
            payment_method: paymentMethod,
            payment_status: sanitizedPayment.status,
            payment: sanitizedPayment
        });

        // RF-11: Descuento automático de stock en products (aislado para nunca bloquear el pedido)
        await deductStockForOrderItems(processedItems);

        // RF-16: Notificación automática aislada (nunca bloquea el registro del pedido)
        let orderEmailResult = null;
        try {
            orderEmailResult = await sendOrderNotificationEmail('order_created', savedOrder);
            if (isPaidPaymentStatus(sanitizedPayment.status)) {
                sendOrderNotificationEmail('payment_confirmed', savedOrder).catch(mailErr =>
                    console.error('[Mail Error] payment_confirmed:', mailErr)
                );
            }
        } catch (mailErr) {
            console.error('[Mail Error] POST /api/orders:', mailErr);
        }

        return res.status(201).json({
            success: true,
            orderId: folio,
            folio,
            embroideryImageUrl: processedItems[0].embroideryImageUrl,
            orderRecord: savedOrder,
            emailNotification: orderEmailResult,
            message: 'Orden registrada en taller'
        });
    } catch (error) {
        console.error('Error al registrar la orden:', error);
        return res.status(500).json({
            success: false,
            error: 'Error interno al guardar la orden en el servidor.',
            details: error.message
        });
    }
});

// ============================================================================
// 4B. INTEGRACIÓN DE PAGOS CON MERCADO PAGO (/api/payments/...)
// ============================================================================

/**
 * POST /api/payments/create-preference
 * 1. Recibe los artículos del carrito, datos del cliente/facturación y el código de cupón.
 * 2. Valida el cupón contra la tabla public.coupons en Supabase y calcula subtotal, descuento, IVA y total en el servidor.
 * 3. Genera un folio único (AH-2026-XXXX) y guarda el pedido en public.orders con payment_status = 'pending' y production_stage = 'Cotización'.
 * 4. Crea la preferencia de pago en Mercado Pago con back_urls (success, failure, pending) dinámicas y devuelve init_point / sandbox_init_point y el folio.
 */
app.post('/api/payments/create-preference', async (req, res) => {
    try {
        const { user, items, order, billing, couponCode, createdAt } = req.body || {};

        if (!user || !user.name || !user.email) {
            return res.status(400).json({
                success: false,
                error: 'Inicia sesión o proporciona nombre y correo del cliente antes de pagar con Mercado Pago.'
            });
        }

        const rawItems = Array.isArray(items) && items.length > 0
            ? items
            : (order ? [order] : []);

        if (rawItems.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'El carrito está vacío. Agrega al menos un artículo antes de proceder al pago.'
            });
        }

        const folio = await generateUniqueOrderFolio();
        const validation = await prepareValidatedOrderItemsAndPricing({
            rawItems,
            couponCode,
            folio
        });

        if (!validation.ok) {
            return res.status(validation.status).json({
                success: false,
                error: validation.error
            });
        }

        const { processedItems, subtotal, discount, tax, total, appliedCoupon } = validation;
        const normalizedBilling = normalizeBilling(billing);
        const orderTimestamp = createdAt || new Date().toISOString();
        const baseUrl = resolveDynamicAppUrl(req);

        const backUrls = {
            success: `${baseUrl}/login/login.html?mp_status=approved&folio=${encodeURIComponent(folio)}`,
            failure: `${baseUrl}/login/login.html?mp_status=rejected&folio=${encodeURIComponent(folio)}`,
            pending: `${baseUrl}/login/login.html?mp_status=pending&folio=${encodeURIComponent(folio)}`
        };

        const initialPaymentDetails = {
            method: 'mercadopago',
            methodLabel: 'Mercado Pago Checkout Pro',
            status: 'pending',
            reference: `MP-${folio}`,
            preferenceId: null,
            init_point: null,
            sandbox_init_point: null
        };

        // Guardar orden inicial en Supabase con payment_status = 'pending' y etapa = 'Cotización'
        let savedOrder = await insertOrderIntoStore({
            folio,
            orderId: folio,
            createdAt: orderTimestamp,
            production_stage: 'Cotización',
            status: 'Cotización',
            customer_name: user.name,
            customer_email: user.email,
            user: {
                name: user.name,
                email: user.email,
                role: VALID_ROLES.includes(user.role) ? user.role : 'Cliente'
            },
            billing: normalizedBilling,
            items: processedItems,
            order: processedItems[0],
            subtotal,
            discount,
            tax,
            total,
            coupon_code: appliedCoupon ? appliedCoupon.code : null,
            pricing: {
                subtotal,
                discount,
                taxRate: TAX_RATE,
                tax,
                total,
                currency: 'MXN',
                coupon: appliedCoupon
            },
            payment_method: 'mercadopago',
            payment_status: 'pending',
            payment: initialPaymentDetails
        });

        // Construir items para Mercado Pago asegurando que el importe total cobrado coincida exactamente con "total"
        let mpItems = [];
        if (discount === 0 && tax > 0) {
            mpItems = processedItems.map((it) => ({
                id: `${folio}-${it.itemIndex}`,
                title: `${it.garmentName} (${it.techniqueName})`,
                description: `Color: ${it.fabricColorName || it.fabricColor} • Cant: ${it.quantity}`,
                category_id: 'fashion',
                quantity: Number(it.quantity),
                unit_price: Number(Number(it.unitPrice).toFixed(2)),
                currency_id: 'MXN'
            }));
            mpItems.push({
                id: `${folio}-IVA`,
                title: `IVA (${Math.round(TAX_RATE * 100)}%) — Orden ${folio}`,
                description: 'Impuesto al Valor Agregado',
                category_id: 'others',
                quantity: 1,
                unit_price: Number(Number(tax).toFixed(2)),
                currency_id: 'MXN'
            });
        } else {
            const summaryLabel = processedItems
                .map(it => `${it.quantity}x ${it.garmentName}`)
                .join(', ')
                .slice(0, 180);
            mpItems = [
                {
                    id: folio,
                    title: `Pedido ${folio} — ${summaryLabel}`,
                    description: `Subtotal $${subtotal.toFixed(2)}${appliedCoupon ? ` - Cupón ${appliedCoupon.code} ($${discount.toFixed(2)})` : ''} + IVA ($${tax.toFixed(2)})`,
                    category_id: 'fashion',
                    quantity: 1,
                    unit_price: Number(Number(total).toFixed(2)),
                    currency_id: 'MXN'
                }
            ];
        }

        let preferenceId = null;
        let initPoint = null;
        let sandboxInitPoint = null;
        let checkoutUrl = null;
        let returnedUrlField = 'init_point';
        const mpMode = getMercadoPagoMode();

        const mpClient = getMercadoPagoClient();
        if (!mpClient) {
            return res.status(503).json({
                success: false,
                error: 'Mercado Pago no está configurado en el servidor (falta la variable de entorno MP_ACCESS_TOKEN).'
            });
        }

        const cleanPayerEmail = String(user.email || '').trim().toLowerCase();
        const cleanPayerName = String(user.name || '').trim();
        const isTestOrDemoEmail = /(^test_user_|@testuser\.com$|@atelier-demo\.com$|@example\.com$)/i.test(cleanPayerEmail);

        // En producción (APP_USR-), nunca enviar correos de prueba/demo en payer para evitar rechazos de Mercado Pago
        const mpPayer = {};
        if (cleanPayerName) {
            mpPayer.name = cleanPayerName;
        }
        if (cleanPayerEmail && !(mpMode === 'PROD' && isTestOrDemoEmail)) {
            mpPayer.email = cleanPayerEmail;
        }

        const preferenceApi = new Preference(mpClient);
        const preferenceBody = {
            items: mpItems,
            ...(Object.keys(mpPayer).length > 0 ? { payer: mpPayer } : {}),
            external_reference: folio,
            back_urls: backUrls,
            auto_return: 'approved',
            statement_descriptor: 'EXODO BORDADOS',
            metadata: {
                folio,
                customer_email: cleanPayerEmail,
                coupon_code: appliedCoupon ? appliedCoupon.code : null,
                subtotal,
                discount,
                tax,
                total
            }
        };

        let mpResponse = null;
        try {
            mpResponse = await preferenceApi.create({ body: preferenceBody });
        } catch (mpErr) {
            // En desarrollo local con http://localhost, algunas cuentas de MP rechazan auto_return en HTTP no-SSL.
            // Reintentamos automáticamente sin auto_return para no bloquear pruebas locales.
            const errMsg = String(mpErr?.message || '');
            if (/auto_return|back_url/i.test(errMsg)) {
                const fallbackBody = { ...preferenceBody };
                delete fallbackBody.auto_return;
                mpResponse = await preferenceApi.create({ body: fallbackBody });
            } else {
                throw mpErr;
            }
        }

        preferenceId = mpResponse.id || null;
        if (mpMode === 'SANDBOX') {
            initPoint = mpResponse.init_point || null;
            sandboxInitPoint = mpResponse.sandbox_init_point || mpResponse.init_point || null;
            checkoutUrl = sandboxInitPoint;
            returnedUrlField = 'sandbox_init_point';
        } else {
            // En PROD (APP_USR-), devolver siempre init_point y nunca sandbox_init_point
            initPoint = mpResponse.init_point || null;
            sandboxInitPoint = null;
            checkoutUrl = initPoint;
            returnedUrlField = 'init_point';
        }

        // Log de diagnóstico seguro para Vercel Logs (sin imprimir jamás el token)
        console.log(
            `[Mercado Pago] Folio: ${folio} | Modo detectado: ${mpMode} | URL devuelta: ${returnedUrlField} | Preference ID: ${preferenceId || 'N/A'}`
        );

        const updatedOrder = await updateOrderPaymentInStore(folio, 'pending', {
            method: 'mercadopago',
            methodLabel: 'Mercado Pago Checkout Pro',
            reference: preferenceId ? `MP-${preferenceId}` : `MP-${folio}`,
            preferenceId,
            init_point: initPoint,
            sandbox_init_point: sandboxInitPoint
        });

        if (updatedOrder) {
            savedOrder = updatedOrder;
        }

        // RF-11: Descuento automático de stock en products (aislado para nunca bloquear el checkout MP)
        await deductStockForOrderItems(processedItems);

        // RF-16: Notificación automática aislada (nunca bloquea la creación de preferencia MP)
        try {
            await sendOrderNotificationEmail('order_created', savedOrder);
        } catch (mailErr) {
            console.error('[Mail Error] POST /api/payments/create-preference:', mailErr);
        }

        return res.status(201).json({
            success: true,
            folio,
            orderId: folio,
            mpMode,
            preferenceId,
            checkout_url: checkoutUrl,
            init_point: initPoint,
            sandbox_init_point: sandboxInitPoint,
            back_urls: backUrls,
            pricing: {
                subtotal,
                discount,
                taxRate: TAX_RATE,
                tax,
                total,
                currency: 'MXN',
                coupon: appliedCoupon
            },
            orderRecord: savedOrder,
            message: 'Preferencia de Mercado Pago creada y pedido registrado en Supabase.'
        });
    } catch (error) {
        console.error('Error en POST /api/payments/create-preference:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo generar la preferencia de pago en Mercado Pago.',
            details: error.message
        });
    }
});

/**
 * POST /api/payments/confirm-return
 * Verifica el retorno del usuario desde las back_urls de Mercado Pago (success, failure, pending),
 * actualiza el estado del pago en la tabla public.orders de Supabase y devuelve el registro para imprimir el recibo.
 */
app.post('/api/payments/confirm-return', async (req, res) => {
    try {
        const {
            folio,
            external_reference,
            payment_id,
            collection_id,
            status,
            collection_status,
            mp_status,
            preference_id,
            payment_type
        } = req.body || {};

        const targetFolio = String(folio || external_reference || '').trim().toUpperCase();
        if (!targetFolio) {
            return res.status(400).json({
                success: false,
                error: 'Falta el folio del pedido para confirmar el estado del pago.'
            });
        }

        const existingOrder = await getOrderFromStore(targetFolio);
        if (!existingOrder) {
            return res.status(404).json({
                success: false,
                error: `No se encontró el pedido con folio ${targetFolio} en Supabase.`
            });
        }

        const resolvedPaymentId = String(payment_id || collection_id || '').trim() || null;
        let rawStatus = String(status || collection_status || mp_status || 'pending').trim().toLowerCase();

        // Si tenemos un payment_id real numérico y MP_ACCESS_TOKEN configurado, consultamos a Mercado Pago para confirmar
        const mpClient = getMercadoPagoClient();
        if (mpClient && Payment && resolvedPaymentId && /^\d+$/.test(resolvedPaymentId)) {
            try {
                const paymentApi = new Payment(mpClient);
                const mpPayment = await paymentApi.get({ id: resolvedPaymentId });
                if (mpPayment && mpPayment.status) {
                    rawStatus = String(mpPayment.status).toLowerCase();
                }
            } catch (verifyErr) {
                console.warn(`[Mercado Pago Verify Warning] No se pudo consultar payment_id ${resolvedPaymentId}:`, verifyErr.message);
            }
        }

        let normalizedPaymentStatus = 'pending';
        if (['approved', 'success', ' accredited'].includes(rawStatus)) {
            normalizedPaymentStatus = 'approved';
        } else if (['rejected', 'failure', 'cancelled', 'canceled', 'charged_back', 'refunded'].includes(rawStatus)) {
            normalizedPaymentStatus = 'rejected';
        } else {
            normalizedPaymentStatus = 'pending';
        }

        const updatedOrder = await updateOrderPaymentInStore(targetFolio, normalizedPaymentStatus, {
            method: 'mercadopago',
            methodLabel: 'Mercado Pago Checkout Pro',
            status: normalizedPaymentStatus,
            paymentId: resolvedPaymentId || existingOrder.payment?.paymentId || null,
            preferenceId: preference_id || existingOrder.payment?.preferenceId || null,
            paymentType: payment_type || null,
            reference: resolvedPaymentId
                ? `MP-PAY-${resolvedPaymentId}`
                : (existingOrder.payment?.reference || `MP-${targetFolio}`)
        });

        const finalOrder = updatedOrder || existingOrder;
        const wasAlreadyApproved = String(existingOrder.payment_status || '').toLowerCase() === 'approved';
        let emailNotification = {
            simulated: true,
            to: finalOrder.customer_email,
            billingCopyTo: finalOrder.billing?.billingEmail || null,
            subject: `Comprobante de Pedido ${finalOrder.folio} (${normalizedPaymentStatus.toUpperCase()}) — EXODO Bordados`,
            sentAt: new Date().toISOString()
        };

        // RF-16: Enviar correo de confirmación de pago cuando el pago es aprobado
        if (normalizedPaymentStatus === 'approved' && !wasAlreadyApproved) {
            emailNotification = await sendOrderNotificationEmail('payment_confirmed', finalOrder);
        }

        return res.status(200).json({
            success: true,
            folio: finalOrder.folio,
            orderId: finalOrder.folio,
            paymentStatus: normalizedPaymentStatus,
            orderRecord: finalOrder,
            emailNotification
        });
    } catch (error) {
        console.error('Error en POST /api/payments/confirm-return:', error);
        return res.status(500).json({
            success: false,
            error: 'Error al confirmar el estado del pago del pedido.'
        });
    }
});

/**
 * POST /api/payments/webhook
 * Webhook oficial para notificaciones asíncronas de Mercado Pago.
 */
app.post('/api/payments/webhook', async (req, res) => {
    try {
        const topic = req.query?.topic || req.query?.type || req.body?.type || req.body?.topic;
        const dataId = req.query?.['data.id'] || req.query?.id || req.body?.data?.id;

        if ((topic === 'payment' || req.body?.action?.startsWith('payment.')) && dataId) {
            const mpClient = getMercadoPagoClient();
            if (mpClient && Payment && /^\d+$/.test(String(dataId))) {
                const paymentApi = new Payment(mpClient);
                const mpPayment = await paymentApi.get({ id: String(dataId) });
                const folio = mpPayment?.external_reference || mpPayment?.metadata?.folio;
                const mpStatus = String(mpPayment?.status || 'pending').toLowerCase();

                if (folio) {
                    const existingBeforeWebhook = await getOrderFromStore(folio);
                    const wasApproved = String(existingBeforeWebhook?.payment_status || '').toLowerCase() === 'approved';
                    const normalizedStatus = mpStatus === 'approved'
                        ? 'approved'
                        : (['rejected', 'cancelled'].includes(mpStatus) ? 'rejected' : 'pending');

                    const webhookUpdatedOrder = await updateOrderPaymentInStore(folio, normalizedStatus, {
                        method: 'mercadopago',
                        methodLabel: 'Mercado Pago Checkout Pro',
                        paymentId: String(dataId),
                        reference: `MP-PAY-${dataId}`
                    });

                    // RF-16: Correo automático de confirmación de pago desde webhook de Mercado Pago
                    if (normalizedStatus === 'approved' && !wasApproved && (webhookUpdatedOrder || existingBeforeWebhook)) {
                        await sendOrderNotificationEmail('payment_confirmed', webhookUpdatedOrder || existingBeforeWebhook);
                    }
                }
            }
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('Error en POST /api/payments/webhook:', error.message);
        return res.status(200).json({ received: true, warning: error.message });
    }
});

// ============================================================================
// 5. SECCIÓN DE ADMINISTRACIÓN Y GESTIÓN DE PEDIDOS (PROTEGIDA CON ROL ADMIN)
// ============================================================================
const PRODUCTS_FILE = path.join(DATA_DIR, 'products.json');
const INVENTORY_FILE = path.join(DATA_DIR, 'inventory.json');
const QUOTES_FILE = path.join(DATA_DIR, 'quotes.json');

function initJsonFile(filePath, defaultData) {
    if (IS_SERVERLESS) return;
    try {
        if (!fs.existsSync(filePath)) {
            fs.writeFileSync(filePath, JSON.stringify(defaultData, null, 2), 'utf8');
        }
    } catch (_) {}
}

const PRODUCT_CATEGORIES = [
    'Impresión digital',
    'Bordado en playeras',
    'Bordado en gorras',
    'Tazas personalizadas',
    'Vasos personalizados',
    'Tarjetas de presentación',
    'Lonas publicitarias',
    'Artículos promocionales'
];

const DEFAULT_PRODUCTS = [
    { id: 'PRD-01', name: 'Camisa Manga Larga Oxford', category: 'Bordado en playeras', price: 890, description: 'Algodón Egipcio 100% con cuello estructurado.', image_url: null, stock: 45, min_stock: 10, is_active: true, model3d: 'long-shirt' },
    { id: 'PRD-02', name: 'Camisa Manga Corta', category: 'Bordado en playeras', price: 790, description: 'Popelina fina respirable de corte contemporáneo.', image_url: null, stock: 40, min_stock: 10, is_active: true, model3d: 'short-shirt' },
    { id: 'PRD-03', name: 'Playera Crewneck Heavyweight', category: 'Bordado en playeras', price: 520, description: 'Jersey peinado 280 GSM.', image_url: null, stock: 120, min_stock: 25, is_active: true, model3d: 'tshirt' },
    { id: 'PRD-04', name: 'Playera Tipo Polo Piqué', category: 'Bordado en playeras', price: 650, description: 'Tejido piqué doble panal.', image_url: null, stock: 65, min_stock: 15, is_active: true, model3d: 'polo' },
    { id: 'PRD-05', name: 'Hoodie Boxy 450 GSM', category: 'Bordado en playeras', price: 1150, description: 'Felpa francesa pesada.', image_url: null, stock: 30, min_stock: 8, is_active: true, model3d: 'hoodie' },
    { id: 'PRD-06', name: 'Gorra Estructurada 6 Paneles', category: 'Bordado en gorras', price: 450, description: 'Sarga de algodón cepillado.', image_url: null, stock: 85, min_stock: 20, is_active: true, model3d: 'cap' },
    { id: 'PRD-07', name: 'Gorro Beanie Fisherman', category: 'Bordado en gorras', price: 420, description: 'Tejido de punto acanalado.', image_url: null, stock: 50, min_stock: 12, is_active: true, model3d: 'beanie' },
    { id: 'PRD-08', name: 'Taza Cerámica Personalizada 11oz', category: 'Tazas personalizadas', price: 180, description: 'Sublimación HD resistente al microondas.', image_url: null, stock: 160, min_stock: 30, is_active: true, model3d: 'none' },
    { id: 'PRD-09', name: 'Vaso Térmico Acero 20oz', category: 'Vasos personalizados', price: 320, description: 'Grabado láser o impresión UV de alta durabilidad.', image_url: null, stock: 45, min_stock: 12, is_active: true, model3d: 'none' },
    { id: 'PRD-10', name: 'Tarjetas de Presentación (100 pzas)', category: 'Tarjetas de presentación', price: 290, description: 'Papel couché 350g con laminado mate.', image_url: null, stock: 80, min_stock: 15, is_active: true, model3d: 'none' },
    { id: 'PRD-11', name: 'Lona Publicitaria Front 13oz (m²)', category: 'Lonas publicitarias', price: 220, description: 'Impresión gran formato resistente a exterior.', image_url: null, stock: 55, min_stock: 10, is_active: true, model3d: 'none' },
    { id: 'PRD-12', name: 'Plumas y Artículos Promocionales (50 pzas)', category: 'Artículos promocionales', price: 650, description: 'Serigrafía a 1 tinta para eventos o empresas.', image_url: null, stock: 40, min_stock: 10, is_active: true, model3d: 'none' },
    { id: 'PRD-13', name: 'Pulsera Bordada (Prueba MP)', category: 'Artículos promocionales', price: 1, description: 'Pulsera textil tejida ajustable de $1 MXN para pruebas de Mercado Pago.', image_url: null, stock: 200, min_stock: 10, is_active: true, model3d: 'wristband' },
    { id: 'PRD-14', name: 'Impresión DTF / Vinil Textil Full-Color (Pliego)', category: 'Impresión digital', price: 195, description: 'Transferencia digital HD de alta adherencia y tacto suave.', image_url: null, stock: 90, min_stock: 20, is_active: true, model3d: 'none' }
];

const DEFAULT_INVENTORY_MATERIALS = [
    { id: 'MAT-01', name: 'Conos de Hilo Bordado Rayón (Surtido)', category: 'Bordado', unit: 'conos', stock: 60, min_stock: 15 },
    { id: 'MAT-02', name: 'Tinta DTF / Sublimación CMYK + Blanco', category: 'Impresión digital', unit: 'litros', stock: 12, min_stock: 4 },
    { id: 'MAT-03', name: 'Vinil Textil Termoadhesivo PU', category: 'Impresión digital', unit: 'metros', stock: 45, min_stock: 15 },
    { id: 'MAT-04', name: 'Papel Transfer / Film DTF A3', category: 'Impresión digital', unit: 'pzas', stock: 180, min_stock: 40 },
    { id: 'MAT-05', name: 'Rollo Lona Frontlit 13 oz', category: 'Lonas publicitarias', unit: 'rollos', stock: 10, min_stock: 3 },
    { id: 'MAT-06', name: 'Entretela / Backing para Bordado', category: 'Bordado', unit: 'metros', stock: 35, min_stock: 10 }
];

const DEFAULT_INVENTORY = DEFAULT_INVENTORY_MATERIALS.map(m => ({
    id: m.id,
    item: m.name,
    name: m.name,
    category: m.category,
    stock: m.stock,
    minStock: m.min_stock,
    min_stock: m.min_stock,
    unit: m.unit
}));

initJsonFile(PRODUCTS_FILE, DEFAULT_PRODUCTS);
initJsonFile(INVENTORY_FILE, DEFAULT_INVENTORY);
initJsonFile(QUOTES_FILE, []);

// Servir archivos estáticos de /admin
app.use('/admin', express.static(path.join(__dirname, '../admin')));

/**
 * 5A. AUTENTICACIÓN DE PANEL INTERNO (POST /api/admin/login)
 * Permite acceso a roles operativos: Administrador, Diseñador, Producción y Ventas.
 */
app.post('/api/admin/login', async (req, res) => {
    try {
        const { email, password } = req.body || {};

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Ingresa correo y contraseña.'
            });
        }

        const cleanEmail = String(email).trim();
        const user = await findUserByEmail(cleanEmail);

        if (!user || !verifyPassword(String(password), user.passwordHash)) {
            return res.status(401).json({
                success: false,
                error: 'Credenciales inválidas. Verifica tu correo y contraseña.'
            });
        }

        if (!isStaffRole(user.role)) {
            return res.status(403).json({
                success: false,
                error: 'Acceso denegado. Esta cuenta no posee permisos para el panel interno.'
            });
        }

        if (isAdminRole(user.role) && (user.authProvider === 'google' || user.googleId)) {
            return res.status(403).json({
                success: false,
                error: 'Cuenta inválida para administración: el acceso administrativo está aislado de Google OAuth.'
            });
        }

        const safeStaff = sanitizeUser(user);
        const token = createSessionToken(safeStaff);
        setAdminSessionCookie(res, token);

        return res.status(200).json({
            success: true,
            token,
            user: safeStaff,
            isAdmin: isAdminRole(safeStaff.role),
            isStaff: true
        });
    } catch (error) {
        console.error('Error en POST /api/admin/login:', error);
        return res.status(500).json({
            success: false,
            error: 'Error interno al autenticar en el panel.'
        });
    }
});

/**
 * 5B. VERIFICACIÓN DE SESIÓN ACTIVA DEL PANEL INTERNO (GET /api/admin/session)
 * Permitido para: Administrador, Diseñador, Producción y Ventas.
 */
app.get('/api/admin/session', requireRole(STAFF_ROLES), (req, res) => {
    const roleKey = normalizeRoleKey(req.authUser.role);
    return res.status(200).json({
        authenticated: true,
        user: {
            id: req.authUser.id,
            name: req.authUser.name,
            email: req.authUser.email,
            role: toCanonicalRole(req.authUser.role),
            roleKey
        },
        roles: CANONICAL_ROLES,
        database: IS_SUPABASE_CONFIGURED ? 'supabase_postgresql' : 'local_json_fallback',
        stages: PRODUCTION_STAGES
    });
});

/**
 * 5C. CIERRE DE SESIÓN DE ADMINISTRADOR / STAFF (POST /api/admin/logout)
 */
app.post('/api/admin/logout', (req, res) => {
    clearAdminSessionCookie(res);
    return res.status(200).json({
        success: true,
        message: 'Sesión cerrada correctamente.'
    });
});

/**
 * 5C-2. GESTIÓN DE USUARIOS Y ROLES (RF-15 — Exclusivo Administrador)
 * GET /api/admin/users
 * PATCH /api/admin/users/:id/role
 */
app.get('/api/admin/users', requireRole(['Administrador']), async (req, res) => {
    try {
        const users = await listAllUsersFromStore();
        return res.status(200).json({
            success: true,
            roles: CANONICAL_ROLES,
            users
        });
    } catch (error) {
        console.error('[RF-15 Admin Users Error] GET /api/admin/users:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo consultar el listado de usuarios en Supabase.'
        });
    }
});

app.patch('/api/admin/users/:id/role', requireRole(['Administrador']), async (req, res) => {
    try {
        const userId = req.params.id;
        const requestedRole = String(req.body?.role || '').trim();
        const allowedKeys = CANONICAL_ROLES.map(normalizeRoleKey);

        if (!requestedRole || !allowedKeys.includes(normalizeRoleKey(requestedRole))) {
            return res.status(400).json({
                success: false,
                error: `Rol inválido: "${requestedRole}". Roles permitidos: ${CANONICAL_ROLES.join(', ')}.`
            });
        }

        const result = await updateUserRoleInStore(userId, requestedRole, req.authUser);
        if (!result.ok) {
            return res.status(result.status || 400).json({
                success: false,
                error: result.error
            });
        }

        return res.status(200).json({
            success: true,
            user: result.user,
            message: `Rol de ${result.user.email} actualizado a "${result.user.role}".`
        });
    } catch (error) {
        console.error('[RF-15 Admin Users Error] PATCH /api/admin/users/:id/role:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudo actualizar el rol del usuario en Supabase.'
        });
    }
});

/**
 * 5C-3. CAMBIO DE CONTRASEÑA POR ADMINISTRADOR (PATCH /api/admin/users/:id/password)
 * Protegido estrictamente para Administrador. Cifra con hashPassword (crypto.scryptSync 64B + salt 16B)
 * y actualiza la columna password_hash en public.users con casts explícitos ::text.
 */
app.patch('/api/admin/users/:id/password', requireRole(['Administrador']), async (req, res) => {
    try {
        const userId = String(req.params.id || '').trim();
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!password || password.length < 6) {
            return res.status(400).json({
                success: false,
                error: 'La nueva contraseña debe tener al menos 6 caracteres.'
            });
        }

        const result = await updateUserPasswordInStore(userId, password);
        if (!result.ok) {
            return res.status(result.status || 404).json({
                success: false,
                error: result.error
            });
        }

        return res.status(200).json({
            success: true,
            user: result.user,
            message: `Contraseña de ${result.user.email} actualizada correctamente.`
        });
    } catch (error) {
        console.error('[RF-15 Admin Password Error] PATCH /api/admin/users/:id/password:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudo actualizar la contraseña del usuario en Supabase.'
        });
    }
});

/**
 * 5D. LISTADO DE PEDIDOS (GET /api/orders)
 * Protegido con requireRole: Administrador, Diseñador, Producción y Ventas.
 */
app.get('/api/orders', requireRole(STAFF_ROLES), async (req, res) => {
    try {
        const allOrders = await listOrdersFromStore();
        return res.status(200).json(allOrders);
    } catch (error) {
        console.error('Error en GET /api/orders:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo consultar el listado de pedidos.'
        });
    }
});

/**
 * 5D-0. DASHBOARD ADMINISTRATIVO COMPLETO (GET /api/admin/dashboard — RF-18)
 * Protegido: Administrador, Ventas, Producción.
 * Devuelve exactamente los 6 indicadores reales directamente desde Supabase PostgreSQL.
 */
app.get('/api/admin/dashboard', requireRole(['Administrador', 'Ventas', 'Producción']), async (req, res) => {
    try {
        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        const [orderCols] = await Promise.all([
            ensureOrdersSchemaReady(),
            ensureProductsTable(),
            ensureInventoryMaterialsTable(),
            ensureQuotesTableReady()
        ]);

        const hasStatusCol = !orderCols || orderCols.has('status');
        const hasProdStageCol = !orderCols || orderCols.has('production_stage');
        const stageExpr = hasStatusCol && hasProdStageCol
            ? "COALESCE(NULLIF(TRIM(status::text), ''), production_stage::text, 'Cotización')"
            : (hasStatusCol
                  ? "COALESCE(status::text, 'Cotización')"
                  : "COALESCE(production_stage::text, 'Cotización')");

        const [ordersMetricsRes, prodStockRes, matStockRes, quotesCountRes, clientsCountRes] = await Promise.all([
            dbPool.query(`
                SELECT
                    COUNT(*) FILTER (
                        WHERE date_trunc('month', created_at) = date_trunc('month', NOW())
                    )::int AS orders_this_month,
                    COALESCE(SUM(COALESCE(total::numeric, 0)) FILTER (
                        WHERE LOWER(COALESCE(payment_status::text, '')) IN ('pagado', 'pagado_simulado', 'approved', 'paid')
                    ), 0)::numeric(14, 2) AS total_sales,
                    COUNT(*) FILTER (
                        WHERE ${stageExpr} IN (
                            'Diseño aprobado',
                            'En producción',
                            'En bordado o impresión',
                            'Bordado/Impresión',
                            'Empaque'
                        )
                    )::int AS orders_in_production,
                    COUNT(*) FILTER (
                        WHERE ${stageExpr} = 'Entregado'
                    )::int AS delivered_orders
                FROM public.orders
            `),
            dbPool.query('SELECT COALESCE(SUM(GREATEST(COALESCE(stock, 0), 0)), 0)::int AS total FROM public.products'),
            dbPool.query('SELECT COALESCE(SUM(GREATEST(COALESCE(stock, 0), 0)), 0)::int AS total FROM public.inventory_materials'),
            dbPool.query('SELECT COUNT(*)::int AS total FROM public.quotes'),
            dbPool.query("SELECT COUNT(*)::int AS total FROM public.users WHERE LOWER(TRIM(COALESCE(role::text, ''))) = 'cliente'")
        ]);

        const om = ordersMetricsRes.rows[0] || {};
        const ordersThisMonth = Number(om.orders_this_month) || 0;
        const totalSales = Math.round((Number(om.total_sales) || 0) * 100) / 100;
        const ordersInProduction = Number(om.orders_in_production) || 0;
        const deliveredOrders = Number(om.delivered_orders) || 0;
        const availableInventory =
            (Number(prodStockRes.rows[0]?.total) || 0) + (Number(matStockRes.rows[0]?.total) || 0);
        const pendingQuotes = Number(quotesCountRes.rows[0]?.total) || 0;
        const registeredClients = Number(clientsCountRes.rows[0]?.total) || 0;

        return res.status(200).json({
            success: true,
            ordersThisMonth,
            totalSales,
            ordersInProduction,
            deliveredOrders,
            availableInventory,
            pendingQuotes,
            registeredClients
        });
    } catch (error) {
        console.error('[GET /api/admin/dashboard Error]:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudieron consultar los indicadores del dashboard en Supabase.'
        });
    }
});

/**
 * 5D-1. REPORTES DE VENTAS CON FILTRO DE FECHAS (GET /api/admin/reports/sales — RF-14)
 * Protegido: Administrador, Ventas.
 * Acepta ?from=YYYY-MM-DD&to=YYYY-MM-DD y consulta 100% PostgreSQL (Supabase) con casts explícitos.
 */
const salesReportHandler = async (req, res) => {
    try {
        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        const fromParam = String(req.query?.from || '').trim();
        const toParam = String(req.query?.to || '').trim();
        const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;

        if (fromParam && !isoDateRe.test(fromParam)) {
            return res.status(400).json({ success: false, error: 'El parámetro "from" debe tener formato YYYY-MM-DD.' });
        }
        if (toParam && !isoDateRe.test(toParam)) {
            return res.status(400).json({ success: false, error: 'El parámetro "to" debe tener formato YYYY-MM-DD.' });
        }

        await ensureOrdersSchemaReady();

        const whereParts = [];
        const params = [];

        if (fromParam) {
            params.push(fromParam);
            whereParts.push(`created_at::date >= ($${params.length}::text)::date`);
        }
        if (toParam) {
            params.push(toParam);
            whereParts.push(`created_at::date <= ($${params.length}::text)::date`);
        }

        const baseWhereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
        const paidCondition = "LOWER(COALESCE(payment_status::text, '')) IN ('pagado', 'pagado_simulado', 'approved', 'paid')";
        const paidWhereSql = whereParts.length > 0
            ? `WHERE ${paidCondition} AND ${whereParts.join(' AND ')}`
            : `WHERE ${paidCondition}`;

        const [ordersRes, periodRes, revRes] = await Promise.all([
            dbPool.query(
                `SELECT * FROM public.orders ${baseWhereSql} ORDER BY created_at DESC, id DESC`,
                params
            ),
            dbPool.query(
                `SELECT
                    TO_CHAR(created_at, 'YYYY-MM-DD') AS period,
                    TO_CHAR(created_at, 'YYYY-MM') AS month,
                    COUNT(*)::int AS orders_count,
                    COALESCE(SUM(COALESCE(total::numeric, 0)), 0)::numeric(14, 2) AS revenue
                 FROM public.orders
                 ${paidWhereSql}
                 GROUP BY TO_CHAR(created_at, 'YYYY-MM-DD'), TO_CHAR(created_at, 'YYYY-MM')
                 ORDER BY period DESC`,
                params
            ),
            dbPool.query(
                `SELECT
                    COUNT(*)::int AS paid_orders_count,
                    COALESCE(SUM(COALESCE(total::numeric, 0)), 0)::numeric(14, 2) AS accumulated_revenue
                 FROM public.orders
                 ${paidWhereSql}`,
                params
            )
        ]);

        const allOrders = ordersRes.rows.map(mapOrderRowToRecord);
        const paidOrders = allOrders.filter(o => isPaidPaymentStatus(o.payment_status || o.payment?.status));

        const accumulatedRevenue = Math.round((Number(revRes.rows[0]?.accumulated_revenue) || 0) * 100) / 100;
        const paidOrdersCount = Number(revRes.rows[0]?.paid_orders_count) || paidOrders.length;

        const salesByPeriod = periodRes.rows.map(r => ({
            period: r.period,
            month: r.month,
            ordersCount: Number(r.orders_count) || 0,
            revenue: Math.round((Number(r.revenue) || 0) * 100) / 100
        }));

        const productMap = new Map();
        const clientMap = new Map();

        paidOrders.forEach(o => {
            const orderTotal = Number(o.total ?? o.pricing?.total ?? 0) || 0;
            const items = Array.isArray(o.items) && o.items.length > 0 ? o.items : (o.order ? [o.order] : []);
            items.forEach(it => {
                const name = String(it.garmentName || 'Prenda Personalizada').trim();
                const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
                const lineAmount = Number(it.lineTotal ?? ((Number(it.unitPrice ?? it.price) || 0) * qty)) || 0;
                const entry = productMap.get(name) || { name, quantity: 0, revenue: 0, ordersCount: 0 };
                entry.quantity += qty;
                entry.revenue = Math.round((entry.revenue + lineAmount) * 100) / 100;
                entry.ordersCount += 1;
                productMap.set(name, entry);
            });

            const email = String(o.customer_email || o.user?.email || '').trim().toLowerCase();
            const clientName = String(o.customer_name || o.user?.name || 'Cliente').trim();
            const clientKey = email || clientName.toLowerCase();
            const cEntry = clientMap.get(clientKey) || {
                name: clientName,
                email: email || '—',
                ordersCount: 0,
                totalSpent: 0,
                lastOrderAt: o.createdAt || o.created_at || null
            };
            cEntry.ordersCount += 1;
            cEntry.totalSpent = Math.round((cEntry.totalSpent + orderTotal) * 100) / 100;
            if (!cEntry.lastOrderAt || new Date(o.createdAt || o.created_at) > new Date(cEntry.lastOrderAt)) {
                cEntry.lastOrderAt = o.createdAt || o.created_at || null;
            }
            clientMap.set(clientKey, cEntry);
        });

        const topProducts = Array.from(productMap.values()).sort(
            (a, b) => b.quantity - a.quantity || b.revenue - a.revenue
        );

        const frequentClients = Array.from(clientMap.values()).sort(
            (a, b) => b.ordersCount - a.ordersCount || b.totalSpent - a.totalSpent
        );

        const pendingList = allOrders
            .filter(o => {
                const isPaid = isPaidPaymentStatus(o.payment_status || o.payment?.status);
                const stage = normalizeProductionStage(o.status || o.production_stage);
                return !isPaid || stage !== 'Entregado';
            })
            .map(o => ({
                folio: o.folio || o.orderId,
                customerName: o.customer_name || o.user?.name || 'Cliente',
                customerEmail: o.customer_email || o.user?.email || '',
                status: normalizeProductionStage(o.status || o.production_stage),
                paymentStatus: isPaidPaymentStatus(o.payment_status || o.payment?.status)
                    ? 'PAGADO'
                    : String(o.payment_status || o.payment?.status || 'pending'),
                isPaid: isPaidPaymentStatus(o.payment_status || o.payment?.status),
                total: Number(o.total ?? o.pricing?.total ?? 0) || 0,
                createdAt: o.createdAt || o.created_at || null
            }));

        return res.status(200).json({
            success: true,
            filters: {
                from: fromParam || null,
                to: toParam || null
            },
            accumulatedRevenue,
            totalSales: accumulatedRevenue,
            totalOrders: allOrders.length,
            paidOrdersCount,
            salesByPeriod,
            topProducts,
            frequentClients,
            pendingOrders: {
                count: pendingList.length,
                orders: pendingList
            }
        });
    } catch (error) {
        console.error('[GET /api/admin/reports/sales Error]:', error);
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudo generar el reporte de ventas desde Supabase.'
        });
    }
};

app.get('/api/admin/reports/sales', requireRole(['Administrador', 'Ventas']), salesReportHandler);
app.get('/api/admin/reports', requireRole(['Administrador', 'Ventas']), salesReportHandler);

/**
 * 5D-2. PEDIDOS DEL CLIENTE AUTENTICADO (GET /api/orders/my-orders — RF-09)
 * Devuelve los pedidos del usuario autenticado con su etapa actual entre las 7 etapas.
 */
app.get('/api/orders/my-orders', requireAuth, async (req, res) => {
    try {
        const myOrders = await listOrdersByCustomerEmailFromStore(req.authUser.email);
        return res.status(200).json({
            success: true,
            stages: PRODUCTION_STAGES,
            orders: myOrders
        });
    } catch (error) {
        console.error('Error en GET /api/orders/my-orders:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudieron consultar tus pedidos en este momento.'
        });
    }
});

/**
 * 5E. DETALLE DE UN PEDIDO POR FOLIO O ID (GET /api/orders/:orderId)
 * Permite consulta por folio exacto (AH-2026-XXXX) para seguimiento y comprobante post-pago,
 * o consulta autenticada por ID para el propietario o personal autorizado.
 */
app.get('/api/orders/:orderId', async (req, res) => {
    try {
        const lookup = String(req.params.orderId || '').trim();
        const found = await getOrderFromStore(lookup);
        if (!found) {
            return res.status(404).json({
                success: false,
                error: `Pedido ${lookup} no encontrado.`
            });
        }

        const isExactFolioLookup = /^AH-\d{4}-\d{4,}$/i.test(lookup);
        if (!isExactFolioLookup) {
            const token = extractTokenFromRequest(req);
            const decoded = verifySessionToken(token);
            if (!decoded) {
                return res.status(401).json({
                    success: false,
                    error: 'Inicia sesión o proporciona el folio completo del pedido.'
                });
            }
            const isOwner =
                String(found.customer_email || '').toLowerCase() ===
                String(decoded.email || '').toLowerCase();
            if (!isStaffRole(decoded.role) && !isOwner) {
                return res.status(403).json({
                    success: false,
                    error: 'No tienes permiso para inspeccionar este pedido.'
                });
            }
        }

        return res.status(200).json({ success: true, order: found });
    } catch (error) {
        console.error('Error en GET /api/orders/:orderId:', error);
        return res.status(500).json({
            success: false,
            error: 'Error al consultar el detalle del pedido.'
        });
    }
});

/**
 * 5F. ACTUALIZACIÓN DE ETAPA DE PRODUCCIÓN EN SUPABASE (PATCH /api/orders/:id/status — RF-09 + RF-16)
 * Permitido para: Administrador, Diseñador, Producción y Ventas.
 * Valida las 7 etapas oficiales y dispara notificación automática por correo al cliente.
 */
app.patch('/api/orders/:id/status', requireRole(STAFF_ROLES), async (req, res) => {
    try {
        const orderKey = req.params.id;
        const rawRequestedStage = String(req.body?.status || req.body?.production_stage || '').trim();
        const canonicalStage = PRODUCTION_STAGES.find(
            s => stripAccents(s).toLowerCase() === stripAccents(rawRequestedStage).toLowerCase()
        ) || (stripAccents(rawRequestedStage).toLowerCase() === 'bordado/impresion' ? 'En bordado o impresión' : null);

        if (!canonicalStage) {
            return res.status(400).json({
                success: false,
                error: `Etapa de producción inválida: "${rawRequestedStage}". Etapas permitidas: ${PRODUCTION_STAGES.join(', ')}.`
            });
        }

        const previousOrder = await getOrderFromStore(orderKey);
        if (!previousOrder) {
            return res.status(404).json({
                success: false,
                error: `Pedido "${orderKey}" no encontrado.`
            });
        }

        const updatedOrder = await updateOrderStageInStore(orderKey, canonicalStage);
        if (!updatedOrder) {
            return res.status(404).json({
                success: false,
                error: `Pedido "${orderKey}" no encontrado.`
            });
        }

        // RF-16: Enviar correo automático aislado para que ningún fallo o demora SMTP impida guardar el estatus
        let emailNotification = null;
        const emailEvent = getEmailEventForStage(canonicalStage);
        if (emailEvent && previousOrder.status !== canonicalStage) {
            try {
                const timeoutFallback = new Promise(resolve =>
                    setTimeout(() => resolve({ sent: false, simulated: true, reason: 'smtp_timeout' }), 5000)
                );
                emailNotification = await Promise.race([
                    sendOrderNotificationEmail(emailEvent, updatedOrder, { stage: canonicalStage }),
                    timeoutFallback
                ]);
            } catch (mailErr) {
                console.error('[Mail Error] PATCH /api/orders/:id/status:', mailErr);
                emailNotification = { sent: false, simulated: true, error: mailErr.message };
            }
        }

        return res.status(200).json({
            success: true,
            order: updatedOrder,
            emailNotification,
            message: `Etapa del pedido ${updatedOrder.folio} actualizada a "${canonicalStage}".`
        });
    } catch (error) {
        console.error('[PATCH /api/orders/:id/status Error]:', {
            orderKey: req.params.id,
            requestedStage: req.body?.status || req.body?.production_stage,
            message: error.message,
            code: error.code,
            constraint: error.constraint,
            detail: error.detail
        });
        return res.status(500).json({
            success: false,
            error: error.message || 'No se pudo actualizar la etapa del pedido.',
            code: error.code || null,
            constraint: error.constraint || null
        });
    }
});

// ============================================================================
// RF-01: GESTIÓN DE PRODUCTOS Y SERVICIOS (CRUD EN SUPABASE POSTGRESQL)
// RF-11: ADMINISTRACIÓN DE INVENTARIO (PRODUCTOS + MATERIALES + STOCK AUTO)
// ============================================================================
let productsTableReadyPromise = null;
let materialsTableReadyPromise = null;

function mapProductRow(row) {
    if (!row) return null;
    const stock = Number.isFinite(Number(row.stock)) ? Number(row.stock) : 0;
    const minStock = Number.isFinite(Number(row.min_stock ?? row.minStock)) ? Number(row.min_stock ?? row.minStock) : 5;
    const isActive = row.is_active !== undefined ? Boolean(row.is_active) : true;
    return {
        id: String(row.id),
        name: String(row.name || '').trim(),
        description: String(row.description || '').trim(),
        category: String(row.category || 'Artículos promocionales').trim(),
        price: Number(row.price) || 0,
        image_url: row.image_url || row.imageUrl || null,
        stock,
        min_stock: minStock,
        minStock,
        is_active: isActive,
        model3d: row.model3d || 'none',
        created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

function mapMaterialRow(row) {
    if (!row) return null;
    const stock = Number.isFinite(Number(row.stock)) ? Number(row.stock) : 0;
    const minStock = Number.isFinite(Number(row.min_stock ?? row.minStock)) ? Number(row.min_stock ?? row.minStock) : 5;
    const name = String(row.name || row.item || '').trim();
    return {
        id: String(row.id),
        name,
        item: name,
        category: String(row.category || 'Insumos de taller').trim(),
        unit: String(row.unit || 'pzas').trim(),
        stock,
        min_stock: minStock,
        minStock,
        updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null
    };
}

async function ensureProductsTable() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return;
    if (!productsTableReadyPromise) {
        productsTableReadyPromise = (async () => {
            await dbPool.query(`
                CREATE TABLE IF NOT EXISTS public.products (
                    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                    name TEXT NOT NULL,
                    description TEXT DEFAULT '',
                    category TEXT NOT NULL,
                    price NUMERIC(10, 2) NOT NULL DEFAULT 0,
                    image_url TEXT NULL,
                    stock INTEGER NOT NULL DEFAULT 0,
                    min_stock INTEGER NOT NULL DEFAULT 5,
                    is_active BOOLEAN NOT NULL DEFAULT TRUE,
                    model3d TEXT NOT NULL DEFAULT 'none',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            const alterStmts = [
                "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';",
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS image_url TEXT;',
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 0;',
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS min_stock INTEGER NOT NULL DEFAULT 5;',
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;',
                "ALTER TABLE public.products ADD COLUMN IF NOT EXISTS model3d TEXT NOT NULL DEFAULT 'none';",
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();',
                'ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();'
            ];
            for (const sql of alterStmts) {
                try {
                    await dbPool.query(sql);
                } catch (e) {
                    console.warn('[Supabase Products DDL Notice]:', e.message);
                }
            }

            const { rows } = await dbPool.query('SELECT COUNT(*)::int AS total FROM public.products');
            if (rows[0].total === 0) {
                for (const p of DEFAULT_PRODUCTS) {
                    await dbPool.query(
                        `INSERT INTO public.products (
                            id, name, description, category, price, image_url, stock, min_stock, is_active, model3d
                         ) VALUES (
                            $1::text, $2::text, $3::text, $4::text, $5::numeric, $6::text, $7::int, $8::int, $9::boolean, $10::text
                         ) ON CONFLICT (id) DO NOTHING`,
                        [
                            p.id,
                            p.name,
                            p.description || '',
                            p.category,
                            Number(p.price) || 0,
                            p.image_url || null,
                            Number(p.stock) || 25,
                            Number(p.min_stock) || 5,
                            p.is_active !== false,
                            p.model3d || 'none'
                        ]
                    );
                }
            } else {
                // Asegurar que productos semilla antiguos sin stock inicializado reciban stock base si están en 0 y sin updated_at distinto
                for (const p of DEFAULT_PRODUCTS) {
                    await dbPool.query(
                        `UPDATE public.products
                         SET model3d = CASE WHEN model3d IS NULL OR model3d = 'none' THEN $2::text ELSE model3d END,
                             stock = CASE WHEN stock = 0 AND updated_at = created_at THEN $3::int ELSE stock END,
                             min_stock = CASE WHEN min_stock IS NULL THEN $4::int ELSE min_stock END
                         WHERE id::text = $1::text`,
                        [p.id, p.model3d || 'none', Number(p.stock) || 25, Number(p.min_stock) || 5]
                    ).catch(() => {});
                }
            }
        })().catch((err) => {
            productsTableReadyPromise = null;
            console.error('[Supabase ensureProductsTable Error]:', err.message);
            throw err;
        });
    }
    return productsTableReadyPromise;
}

async function ensureInventoryMaterialsTable() {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) return;
    if (!materialsTableReadyPromise) {
        materialsTableReadyPromise = (async () => {
            await dbPool.query(`
                CREATE TABLE IF NOT EXISTS public.inventory_materials (
                    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL DEFAULT 'Insumos de taller',
                    unit TEXT NOT NULL DEFAULT 'pzas',
                    stock INTEGER NOT NULL DEFAULT 0,
                    min_stock INTEGER NOT NULL DEFAULT 5,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
            `);
            const alterStmts = [
                "ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'Insumos de taller';",
                "ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT 'pzas';",
                'ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 0;',
                'ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS min_stock INTEGER NOT NULL DEFAULT 5;',
                'ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();'
            ];
            for (const sql of alterStmts) {
                try {
                    await dbPool.query(sql);
                } catch (e) {
                    console.warn('[Supabase Materials DDL Notice]:', e.message);
                }
            }

            const { rows } = await dbPool.query('SELECT COUNT(*)::int AS total FROM public.inventory_materials');
            if (rows[0].total === 0) {
                for (const m of DEFAULT_INVENTORY_MATERIALS) {
                    await dbPool.query(
                        `INSERT INTO public.inventory_materials (name, category, unit, stock, min_stock)
                         VALUES ($1::text, $2::text, $3::text, $4::int, $5::int)`,
                        [m.name, m.category, m.unit, Number(m.stock) || 0, Number(m.min_stock) || 5]
                    );
                }
            }
        })().catch((err) => {
            materialsTableReadyPromise = null;
            console.error('[Supabase ensureInventoryMaterialsTable Error]:', err.message);
            throw err;
        });
    }
    return materialsTableReadyPromise;
}

async function resolveProductImageUrl({ image_url, imageUrl, imageDataUrl, productId }) {
    const rawUrl = String(image_url ?? imageUrl ?? '').trim();
    const rawData = String(imageDataUrl || '').trim();
    if (!rawData) {
        return rawUrl || null;
    }
    const stored = await validateAndStoreQuoteLogo({
        logoDataUrl: rawData,
        logoUrl: rawUrl || null,
        logoName: `${productId || 'product'}.png`,
        quoteId: productId || 'product'
    });
    if (!stored.ok) {
        throw new Error(stored.error || 'Imagen de producto inválida.');
    }
    return stored.logoUrl;
}

// RF-11: Descuento automático de stock en products al crear/confirmar pedidos (nunca bloquea el pedido)
async function deductStockForOrderItems(items = []) {
    if (!Array.isArray(items) || items.length === 0) return;
    try {
        if (IS_SUPABASE_CONFIGURED && dbPool) {
            await ensureProductsTable();
            for (const item of items) {
                const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                const explicitProductId = String(item.product_id || item.productId || '').trim();
                const garmentType = String(item.garmentType || '').trim();
                const garmentName = String(item.garmentName || '').trim();

                try {
                    if (explicitProductId) {
                        const r = await dbPool.query(
                            `UPDATE public.products
                             SET stock = GREATEST(stock - $1::int, 0), updated_at = NOW()
                             WHERE id::text = $2::text`,
                            [qty, explicitProductId]
                        );
                        if (r.rowCount > 0) continue;
                    }
                    if (garmentType && garmentType !== 'custom' && garmentType !== 'none') {
                        const r = await dbPool.query(
                            `UPDATE public.products
                             SET stock = GREATEST(stock - $1::int, 0), updated_at = NOW()
                             WHERE LOWER(model3d::text) = LOWER($2::text)`,
                            [qty, garmentType]
                        );
                        if (r.rowCount > 0) continue;
                    }
                    if (garmentName) {
                        await dbPool.query(
                            `UPDATE public.products
                             SET stock = GREATEST(stock - $1::int, 0), updated_at = NOW()
                             WHERE LOWER(name::text) = LOWER($2::text)`,
                            [qty, garmentName]
                        );
                    }
                } catch (itemErr) {
                    console.warn('[RF-11 Stock Deduction Item Warning]:', itemErr.message);
                }
            }
            return;
        }

        if (!IS_SERVERLESS) {
            const products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow);
            let changed = false;
            for (const item of items) {
                const qty = Math.max(1, parseInt(item.quantity, 10) || 1);
                const target = products.find(p =>
                    (item.product_id && p.id === String(item.product_id)) ||
                    (item.garmentType && p.model3d === item.garmentType) ||
                    (item.garmentName && p.name.toLowerCase() === String(item.garmentName).toLowerCase())
                );
                if (target) {
                    target.stock = Math.max(0, Number(target.stock || 0) - qty);
                    target.updated_at = new Date().toISOString();
                    changed = true;
                }
            }
            if (changed) writeJsonArray(PRODUCTS_FILE, products);
        }
    } catch (err) {
        console.warn('[RF-11 Stock Deduction Warning]:', err.message);
    }
}

/**
 * RF-01A. CATÁLOGO PÚBLICO DE PRODUCTOS ACTIVOS (GET /api/products?category=...)
 */
app.get('/api/products', async (req, res) => {
    const categoryFilter = String(req.query?.category || '').trim();

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        try {
            await ensureProductsTable();
            const querySql = categoryFilter
                ? `SELECT * FROM public.products
                   WHERE is_active = TRUE AND LOWER(category::text) = LOWER($1::text)
                   ORDER BY created_at ASC, id ASC`
                : `SELECT * FROM public.products
                   WHERE is_active = TRUE
                   ORDER BY created_at ASC, id ASC`;
            const params = categoryFilter ? [categoryFilter] : [];
            const { rows } = await dbPool.query(querySql, params);
            return res.status(200).json(rows.map(mapProductRow));
        } catch (err) {
            console.error('[GET /api/products Supabase Error]:', err.message);
            return res.status(500).json({ error: err.message || 'Error consultando productos en Supabase.' });
        }
    }

    let products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow).filter(p => p.is_active);
    if (categoryFilter) {
        products = products.filter(p => p.category.toLowerCase() === categoryFilter.toLowerCase());
    }
    return res.status(200).json(products);
});

/**
 * RF-01B. LISTADO COMPLETO DE PRODUCTOS PARA PANEL (GET /api/admin/products)
 * Protegido: Administrador, Ventas, Producción (incluye activos e inactivos)
 */
app.get('/api/admin/products', requireRole(['Administrador', 'Ventas', 'Producción']), async (req, res) => {
    if (IS_SUPABASE_CONFIGURED && dbPool) {
        try {
            await ensureProductsTable();
            const { rows } = await dbPool.query(
                'SELECT * FROM public.products ORDER BY created_at ASC, id ASC'
            );
            return res.status(200).json({
                success: true,
                categories: PRODUCT_CATEGORIES,
                products: rows.map(mapProductRow)
            });
        } catch (err) {
            console.error('[GET /api/admin/products Supabase Error]:', err.message);
            return res.status(500).json({ success: false, error: err.message });
        }
    }

    const products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow);
    return res.status(200).json({ success: true, categories: PRODUCT_CATEGORIES, products });
});

/**
 * RF-01C. CREAR PRODUCTO (POST /api/admin/products y alias POST /api/products)
 * Protegido: Exclusivo Administrador
 */
const createProductHandler = async (req, res) => {
    try {
        const {
            name,
            description,
            category,
            price,
            image_url,
            imageUrl,
            imageDataUrl,
            stock,
            min_stock,
            minStock,
            is_active,
            model3d
        } = req.body || {};

        if (!name || !category || price === undefined || price === null || price === '') {
            return res.status(400).json({ success: false, error: 'Nombre, categoría y precio son obligatorios.' });
        }

        const numericPrice = Number(price);
        if (Number.isNaN(numericPrice) || numericPrice < 0) {
            return res.status(400).json({ success: false, error: 'El precio debe ser un número mayor o igual a 0.' });
        }

        const productId = `PRD-${Date.now().toString().slice(-6)}`;
        const resolvedImageUrl = await resolveProductImageUrl({ image_url, imageUrl, imageDataUrl, productId });
        const numericStock = Math.max(0, parseInt(stock ?? 0, 10) || 0);
        const numericMinStock = Math.max(0, parseInt(min_stock ?? minStock ?? 5, 10) || 5);
        const activeFlag = is_active === undefined ? true : Boolean(is_active);

        const newProduct = mapProductRow({
            id: productId,
            name: String(name).trim(),
            description: String(description || '').trim(),
            category: String(category).trim(),
            price: numericPrice,
            image_url: resolvedImageUrl,
            stock: numericStock,
            min_stock: numericMinStock,
            is_active: activeFlag,
            model3d: String(model3d || 'none').trim() || 'none',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
        });

        if (IS_SUPABASE_CONFIGURED && dbPool) {
            await ensureProductsTable();
            const { rows } = await dbPool.query(
                `INSERT INTO public.products (
                    id, name, description, category, price, image_url, stock, min_stock, is_active, model3d
                 ) VALUES (
                    $1::text, $2::text, $3::text, $4::text, $5::numeric, $6::text, $7::int, $8::int, $9::boolean, $10::text
                 ) RETURNING *`,
                [
                    newProduct.id,
                    newProduct.name,
                    newProduct.description,
                    newProduct.category,
                    newProduct.price,
                    newProduct.image_url,
                    newProduct.stock,
                    newProduct.min_stock,
                    newProduct.is_active,
                    newProduct.model3d
                ]
            );
            const saved = mapProductRow(rows[0]);
            return res.status(201).json({ success: true, product: saved, ...saved });
        }

        const products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow);
        products.push(newProduct);
        writeJsonArray(PRODUCTS_FILE, products);
        return res.status(201).json({ success: true, product: newProduct, ...newProduct });
    } catch (err) {
        console.error('[POST /api/admin/products Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'Error al guardar el producto en Supabase.' });
    }
};

app.post('/api/admin/products', requireRole(['Administrador']), createProductHandler);
app.post('/api/products', requireRole(['Administrador']), createProductHandler);

/**
 * RF-01D. ACTUALIZAR PRODUCTO (PUT /api/admin/products/:id y alias legacy)
 * Protegido: Exclusivo Administrador
 */
const updateProductHandler = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const body = req.body || {};

        if (IS_SUPABASE_CONFIGURED && dbPool) {
            await ensureProductsTable();
            const existingRes = await dbPool.query(
                'SELECT * FROM public.products WHERE id::text = $1::text LIMIT 1',
                [id]
            );
            if (existingRes.rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Producto no encontrado.' });
            }
            const cur = mapProductRow(existingRes.rows[0]);

            const nextName = body.name !== undefined ? String(body.name).trim() : cur.name;
            const nextDesc = body.description !== undefined ? String(body.description).trim() : cur.description;
            const nextCat = body.category !== undefined ? String(body.category).trim() : cur.category;
            const nextPrice = body.price !== undefined ? Number(body.price) : cur.price;
            const nextStock = body.stock !== undefined ? Math.max(0, parseInt(body.stock, 10) || 0) : cur.stock;
            const nextMinStock = (body.min_stock !== undefined || body.minStock !== undefined)
                ? Math.max(0, parseInt(body.min_stock ?? body.minStock, 10) || 0)
                : cur.min_stock;
            const nextActive = body.is_active !== undefined ? Boolean(body.is_active) : cur.is_active;
            const nextModel3d = body.model3d !== undefined ? String(body.model3d || 'none').trim() : cur.model3d;
            const nextImageUrl = (body.image_url !== undefined || body.imageUrl !== undefined || body.imageDataUrl !== undefined)
                ? await resolveProductImageUrl({
                      image_url: body.image_url,
                      imageUrl: body.imageUrl,
                      imageDataUrl: body.imageDataUrl,
                      productId: id
                  })
                : cur.image_url;

            if (!nextName || !nextCat || Number.isNaN(nextPrice) || nextPrice < 0) {
                return res.status(400).json({ success: false, error: 'Nombre, categoría y precio válido son obligatorios.' });
            }

            const { rows } = await dbPool.query(
                `UPDATE public.products
                 SET name = $1::text,
                     description = $2::text,
                     category = $3::text,
                     price = $4::numeric,
                     image_url = $5::text,
                     stock = $6::int,
                     min_stock = $7::int,
                     is_active = $8::boolean,
                     model3d = $9::text,
                     updated_at = NOW()
                 WHERE id::text = $10::text
                 RETURNING *`,
                [nextName, nextDesc, nextCat, nextPrice, nextImageUrl, nextStock, nextMinStock, nextActive, nextModel3d, id]
            );
            const saved = mapProductRow(rows[0]);
            return res.status(200).json({ success: true, product: saved, ...saved });
        }

        const products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow);
        const idx = products.findIndex((p) => p.id === id);
        if (idx === -1) return res.status(404).json({ success: false, error: 'Producto no encontrado.' });

        const cur = products[idx];
        const updated = mapProductRow({
            ...cur,
            ...body,
            id,
            price: body.price !== undefined ? Number(body.price) : cur.price,
            stock: body.stock !== undefined ? Math.max(0, parseInt(body.stock, 10) || 0) : cur.stock,
            min_stock: (body.min_stock ?? body.minStock) !== undefined ? Math.max(0, parseInt(body.min_stock ?? body.minStock, 10) || 0) : cur.min_stock,
            updated_at: new Date().toISOString()
        });
        products[idx] = updated;
        writeJsonArray(PRODUCTS_FILE, products);
        return res.status(200).json({ success: true, product: updated, ...updated });
    } catch (err) {
        console.error('[PUT /api/admin/products/:id Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'Error al actualizar el producto en Supabase.' });
    }
};

app.put('/api/admin/products/:id', requireRole(['Administrador']), updateProductHandler);
app.patch('/api/admin/products/:id', requireRole(['Administrador']), updateProductHandler);
app.put('/api/products/:id', requireRole(['Administrador']), updateProductHandler);
app.patch('/api/products/:id', requireRole(['Administrador']), updateProductHandler);
app.post('/api/products/:id/update', requireRole(['Administrador']), updateProductHandler);

/**
 * RF-01E. ELIMINAR O DESACTIVAR PRODUCTO (DELETE /api/admin/products/:id y alias DELETE /api/products/:id)
 * Protegido: Exclusivo Administrador. Si el producto aparece referenciado en pedidos, se desactiva (is_active = false).
 */
const deleteProductHandler = async (req, res) => {
    const id = String(req.params.id || '').trim();

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        try {
            await ensureProductsTable();
            const prodRes = await dbPool.query(
                'SELECT * FROM public.products WHERE id::text = $1::text LIMIT 1',
                [id]
            );
            if (prodRes.rows.length === 0) {
                return res.status(404).json({ success: false, error: 'Producto no encontrado.' });
            }
            const prod = mapProductRow(prodRes.rows[0]);

            // Verificar si el producto está referenciado en pedidos históricos
            let isReferencedInOrders = false;
            try {
                const refRes = await dbPool.query(
                    `SELECT 1 FROM public.orders
                     WHERE items::text ILIKE $1::text OR items::text ILIKE $2::text
                     LIMIT 1`,
                    [`%${prod.id}%`, `%${prod.name}%`]
                );
                isReferencedInOrders = refRes.rows.length > 0;
            } catch (_) {}

            if (isReferencedInOrders) {
                const { rows } = await dbPool.query(
                    `UPDATE public.products
                     SET is_active = FALSE, updated_at = NOW()
                     WHERE id::text = $1::text
                     RETURNING *`,
                    [id]
                );
                return res.status(200).json({
                    success: true,
                    ok: true,
                    deactivated: true,
                    product: mapProductRow(rows[0]),
                    message: `El producto "${prod.name}" tiene pedidos históricos y se desactivó (is_active = false) para preservar el historial.`
                });
            }

            await dbPool.query('DELETE FROM public.products WHERE id::text = $1::text', [id]);
            return res.status(200).json({
                success: true,
                ok: true,
                deleted: true,
                deletedId: id,
                message: `Producto "${prod.name}" eliminado permanentemente.`
            });
        } catch (err) {
            console.error('[DELETE /api/admin/products/:id Error]:', err);
            return res.status(500).json({ success: false, error: err.message || 'Error al eliminar el producto en Supabase.' });
        }
    }

    const products = readJsonArray(PRODUCTS_FILE, DEFAULT_PRODUCTS).map(mapProductRow);
    const filtered = products.filter((p) => p.id !== id);
    if (filtered.length === products.length) {
        return res.status(404).json({ success: false, error: 'Producto no encontrado.' });
    }
    writeJsonArray(PRODUCTS_FILE, filtered);
    return res.status(200).json({ success: true, ok: true, deleted: true, deletedId: id });
};

app.delete('/api/admin/products/:id', requireRole(['Administrador']), deleteProductHandler);
app.delete('/api/products/:id', requireRole(['Administrador']), deleteProductHandler);

/**
 * RF-11A. CONSULTA COMPLETA DE INVENTARIO + ALERTAS DE STOCK BAJO (GET /api/admin/inventory)
 * Protegido: Administrador, Producción, Ventas
 */
app.get('/api/admin/inventory', requireRole(['Administrador', 'Producción', 'Ventas']), async (req, res) => {
    try {
        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        await Promise.all([ensureProductsTable(), ensureInventoryMaterialsTable()]);
        const [prodRes, matRes] = await Promise.all([
            dbPool.query('SELECT * FROM public.products ORDER BY created_at ASC, id ASC'),
            dbPool.query('SELECT * FROM public.inventory_materials ORDER BY id ASC')
        ]);
        const products = prodRes.rows.map(mapProductRow);
        const materials = matRes.rows.map(mapMaterialRow);

        const lowStockAlerts = [
            ...products
                .filter(p => p.is_active && Number(p.stock) <= Number(p.min_stock))
                .map(p => ({
                    type: 'product',
                    id: p.id,
                    name: p.name,
                    category: p.category,
                    stock: p.stock,
                    min_stock: p.min_stock,
                    unit: 'pzas'
                })),
            ...materials
                .filter(m => Number(m.stock) <= Number(m.min_stock))
                .map(m => ({
                    type: 'material',
                    id: m.id,
                    name: m.name,
                    category: m.category,
                    stock: m.stock,
                    min_stock: m.min_stock,
                    unit: m.unit
                }))
        ];

        return res.status(200).json({
            success: true,
            products,
            materials,
            lowStockAlerts
        });
    } catch (err) {
        console.error('[GET /api/admin/inventory Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'No se pudo consultar el inventario en Supabase.' });
    }
});

function parseStockAdjustmentPayload(body = {}) {
    if (body.delta !== undefined && body.delta !== null && body.delta !== '') {
        const delta = parseInt(body.delta, 10);
        if (Number.isNaN(delta)) return { ok: false, error: 'El ajuste delta debe ser un número entero.' };
        return { ok: true, mode: 'delta', value: delta };
    }
    const mode = String(body.mode || body.action || '').trim().toLowerCase();
    if (mode === 'add' || mode === 'increment') {
        const amt = Math.abs(parseInt(body.amount ?? body.quantity ?? 1, 10) || 1);
        return { ok: true, mode: 'delta', value: amt };
    }
    if (mode === 'subtract' || mode === 'decrement') {
        const amt = Math.abs(parseInt(body.amount ?? body.quantity ?? 1, 10) || 1);
        return { ok: true, mode: 'delta', value: -amt };
    }
    if (body.stock !== undefined && body.stock !== null && body.stock !== '') {
        const stockVal = parseInt(body.stock, 10);
        if (Number.isNaN(stockVal) || stockVal < 0) {
            return { ok: false, error: 'El stock debe ser un número entero mayor o igual a 0.' };
        }
        return { ok: true, mode: 'set', value: stockVal };
    }
    return { ok: false, error: 'Proporciona "stock" (fijar valor) o "delta" (sumar/restar).' };
}

/**
 * RF-11B. AJUSTAR STOCK DE PRODUCTO (PATCH /api/admin/inventory/products/:id/stock)
 * Protegido: Administrador, Producción
 */
app.patch('/api/admin/inventory/products/:id/stock', requireRole(['Administrador', 'Producción']), async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const adj = parseStockAdjustmentPayload(req.body);
        if (!adj.ok) {
            return res.status(400).json({ success: false, error: adj.error });
        }
        const hasMinStock = req.body?.min_stock !== undefined || req.body?.minStock !== undefined;
        const parsedMinStock = hasMinStock ? Math.max(0, parseInt(req.body.min_stock ?? req.body.minStock, 10) || 0) : null;

        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        await ensureProductsTable();
        let result;
        if (adj.mode === 'delta') {
            const sql = hasMinStock
                ? `UPDATE public.products
                   SET stock = GREATEST(stock + $1::int, 0), min_stock = $2::int, updated_at = NOW()
                   WHERE id::text = $3::text
                   RETURNING *`
                : `UPDATE public.products
                   SET stock = GREATEST(stock + $1::int, 0), updated_at = NOW()
                   WHERE id::text = $2::text
                   RETURNING *`;
            const params = hasMinStock ? [adj.value, parsedMinStock, id] : [adj.value, id];
            result = await dbPool.query(sql, params);
        } else {
            const sql = hasMinStock
                ? `UPDATE public.products
                   SET stock = GREATEST($1::int, 0), min_stock = $2::int, updated_at = NOW()
                   WHERE id::text = $3::text
                   RETURNING *`
                : `UPDATE public.products
                   SET stock = GREATEST($1::int, 0), updated_at = NOW()
                   WHERE id::text = $2::text
                   RETURNING *`;
            const params = hasMinStock ? [adj.value, parsedMinStock, id] : [adj.value, id];
            result = await dbPool.query(sql, params);
        }

        if (result.rowCount === 0 || !result.rows || result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Registro no encontrado en base de datos'
            });
        }
        const product = mapProductRow(result.rows[0]);
        return res.status(200).json({
            success: true,
            product,
            lowStock: product.stock <= product.min_stock
        });
    } catch (err) {
        console.error('[PATCH /api/admin/inventory/products/:id/stock Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'No se pudo actualizar el stock del producto.' });
    }
});

/**
 * RF-11C. AJUSTAR STOCK DE MATERIAL (PATCH /api/admin/inventory/materials/:id/stock)
 * Protegido: Administrador, Producción
 */
const updateMaterialStockHandler = async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const adj = parseStockAdjustmentPayload(req.body);
        if (!adj.ok) {
            return res.status(400).json({ success: false, error: adj.error });
        }
        const hasMinStock = req.body?.min_stock !== undefined || req.body?.minStock !== undefined;
        const parsedMinStock = hasMinStock ? Math.max(0, parseInt(req.body.min_stock ?? req.body.minStock, 10) || 0) : null;

        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        await ensureInventoryMaterialsTable();
        let result;
        if (adj.mode === 'delta') {
            const sql = hasMinStock
                ? `UPDATE public.inventory_materials
                   SET stock = GREATEST(stock + $1::int, 0), min_stock = $2::int, updated_at = NOW()
                   WHERE id::text = $3::text
                   RETURNING *`
                : `UPDATE public.inventory_materials
                   SET stock = GREATEST(stock + $1::int, 0), updated_at = NOW()
                   WHERE id::text = $2::text
                   RETURNING *`;
            const params = hasMinStock ? [adj.value, parsedMinStock, id] : [adj.value, id];
            result = await dbPool.query(sql, params);
        } else {
            const sql = hasMinStock
                ? `UPDATE public.inventory_materials
                   SET stock = GREATEST($1::int, 0), min_stock = $2::int, updated_at = NOW()
                   WHERE id::text = $3::text
                   RETURNING *`
                : `UPDATE public.inventory_materials
                   SET stock = GREATEST($1::int, 0), updated_at = NOW()
                   WHERE id::text = $2::text
                   RETURNING *`;
            const params = hasMinStock ? [adj.value, parsedMinStock, id] : [adj.value, id];
            result = await dbPool.query(sql, params);
        }

        if (result.rowCount === 0 || !result.rows || result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Registro no encontrado en base de datos'
            });
        }
        const material = mapMaterialRow(result.rows[0]);
        return res.status(200).json({
            success: true,
            material,
            lowStock: material.stock <= material.min_stock
        });
    } catch (err) {
        console.error('[PATCH /api/admin/inventory/materials/:id/stock Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'No se pudo actualizar el stock del material.' });
    }
};

app.patch('/api/admin/inventory/materials/:id/stock', requireRole(['Administrador', 'Producción']), updateMaterialStockHandler);

/**
 * RF-11D. ALTA Y BAJA DE MATERIALES INTERNOS (POST / DELETE /api/admin/inventory/materials)
 * Protegido: Administrador, Producción
 */
app.post('/api/admin/inventory/materials', requireRole(['Administrador', 'Producción']), async (req, res) => {
    try {
        const { name, category, unit, stock, min_stock, minStock } = req.body || {};
        if (!name || !String(name).trim()) {
            return res.status(400).json({ success: false, error: 'El nombre del material es obligatorio.' });
        }

        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        const cleanName = String(name).trim();
        const cleanCategory = String(category || 'Insumos de taller').trim();
        const cleanUnit = String(unit || 'pzas').trim();
        const numericStock = Math.max(0, parseInt(stock ?? 0, 10) || 0);
        const numericMinStock = Math.max(0, parseInt(min_stock ?? minStock ?? 5, 10) || 5);

        await ensureInventoryMaterialsTable();
        const { rows } = await dbPool.query(
            `INSERT INTO public.inventory_materials (name, category, unit, stock, min_stock)
             VALUES ($1::text, $2::text, $3::text, $4::int, $5::int)
             RETURNING *`,
            [cleanName, cleanCategory, cleanUnit, numericStock, numericMinStock]
        );
        const saved = mapMaterialRow(rows[0]);
        return res.status(201).json({ success: true, material: saved });
    } catch (err) {
        console.error('[POST /api/admin/inventory/materials Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'No se pudo registrar el material en Supabase.' });
    }
});

app.delete('/api/admin/inventory/materials/:id', requireRole(['Administrador', 'Producción']), async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!IS_SUPABASE_CONFIGURED || !dbPool) {
            return res.status(503).json({
                success: false,
                error: 'Base de datos Supabase no configurada en el servidor.'
            });
        }

        await ensureInventoryMaterialsTable();
        const result = await dbPool.query(
            'DELETE FROM public.inventory_materials WHERE id::text = $1::text',
            [id]
        );
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, error: 'Registro no encontrado en base de datos' });
        }
        return res.status(200).json({ success: true, deletedId: id });
    } catch (err) {
        console.error('[DELETE /api/admin/inventory/materials/:id Error]:', err);
        return res.status(500).json({ success: false, error: err.message || 'No se pudo eliminar el material en Supabase.' });
    }
});

// Alias retrocompatibles para /api/inventory conectados 100% a Supabase (sin mock ni inventory.json)
app.get('/api/inventory', requireRole(['Administrador', 'Producción', 'Ventas']), async (req, res) => {
    if (!IS_SUPABASE_CONFIGURED || !dbPool) {
        return res.status(503).json({ success: false, error: 'Base de datos Supabase no configurada en el servidor.' });
    }
    try {
        await ensureInventoryMaterialsTable();
        const { rows } = await dbPool.query('SELECT * FROM public.inventory_materials ORDER BY id ASC');
        return res.status(200).json(rows.map(mapMaterialRow));
    } catch (err) {
        console.error('[GET /api/inventory Error]:', err.message);
        return res.status(500).json({ success: false, error: err.message || 'Error consultando inventario en Supabase.' });
    }
});

app.patch('/api/inventory/:id', requireRole(['Administrador', 'Producción']), updateMaterialStockHandler);

// Promociones y Cupones en Supabase (Protegido para Administrador y Ventas; la tienda valida mediante POST /api/coupons/validate)
app.get('/api/coupons', requireRole(['Administrador', 'Ventas']), async (req, res) => {
    try {
        const coupons = await listCouponsFromStore();
        res.json(coupons);
    } catch (error) {
        console.error('Error en GET /api/coupons:', error);
        res.status(500).json({ error: 'No se pudieron consultar los cupones.' });
    }
});

app.post('/api/coupons', requireRole(['Administrador', 'Ventas']), async (req, res) => {
    try {
        const { code, discountPercent, discount_type, discount_value, min_subtotal, description } = req.body || {};
        const resolvedValue = Number(discount_value ?? discountPercent);
        if (!code || !resolvedValue) {
            return res.status(400).json({ error: 'Código y valor de descuento obligatorios' });
        }
        const created = await createCouponInStore({
            code,
            discountType: discount_type || 'percentage',
            discountValue: resolvedValue,
            minSubtotal: Number(min_subtotal) || 0,
            description: description || ''
        });
        res.status(201).json(created);
    } catch (error) {
        console.error('Error en POST /api/coupons:', error);
        res.status(500).json({ error: 'No se pudo crear el cupón.' });
    }
});

app.delete('/api/coupons/:code', requireRole(['Administrador', 'Ventas']), async (req, res) => {
    try {
        await deleteCouponFromStore(req.params.code);
        res.json({ success: true });
    } catch (error) {
        console.error('Error en DELETE /api/coupons/:code:', error);
        res.status(500).json({ error: 'No se pudo eliminar el cupón.' });
    }
});

// ============================================================================
// SOLICITUDES DE COTIZACIÓN ESPECIAL (Supabase PostgreSQL + Storage opcional)
// ============================================================================
const QUOTE_MAX_LOGO_BYTES = 5 * 1024 * 1024; // 5 MB
const QUOTE_ALLOWED_MIME_TO_EXT = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/svg+xml': 'svg'
};

function mapQuoteRowToRecord(row) {
    if (!row) return null;
    const quoteId = row.quote_id || row.quoteId || `COT-2026-${row.id || '0000'}`;
    const notes = String(row.notes || row.details || '').trim();
    const logoUrl = row.logo_url || row.logoUrl || null;
    const logoName = row.logo_name || row.logoName || null;
    const createdAt = row.created_at
        ? new Date(row.created_at).toISOString()
        : (row.createdAt || new Date().toISOString());
    return {
        id: row.id || quoteId,
        quoteId,
        quote_id: quoteId,
        name: String(row.name || '').trim(),
        email: String(row.email || '').trim(),
        category: String(row.category || '').trim(),
        quantity: Number(row.quantity) || 1,
        notes,
        details: notes,
        logo_url: logoUrl,
        logoUrl,
        logo_name: logoName,
        logoName,
        status: row.status || 'Cotización',
        createdAt,
        created_at: createdAt
    };
}

async function validateAndStoreQuoteLogo({ logoDataUrl, logoUrl, logoName, quoteId }) {
    const rawDataUrl = typeof logoDataUrl === 'string' ? logoDataUrl.trim() : '';
    const rawUrl = typeof logoUrl === 'string' ? logoUrl.trim() : '';
    const cleanLogoName = typeof logoName === 'string' && logoName.trim()
        ? logoName.trim().slice(0, 180)
        : null;

    if (!rawDataUrl && !rawUrl) {
        return { ok: true, logoUrl: null, logoName: null };
    }

    if (!rawDataUrl && /^https?:\/\//i.test(rawUrl)) {
        return { ok: true, logoUrl: rawUrl, logoName: cleanLogoName };
    }

    const match = rawDataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
        return {
            ok: false,
            status: 400,
            error: 'Formato de imagen no válido. Solo se permiten archivos JPG, JPEG, PNG, WEBP o SVG.'
        };
    }

    const mimeType = match[1].toLowerCase();
    const ext = QUOTE_ALLOWED_MIME_TO_EXT[mimeType] || 'png';
    const base64Body = match[2].replace(/\s+/g, '');
    const buffer = Buffer.from(base64Body, 'base64');

    if (buffer.length === 0) {
        return { ok: false, status: 400, error: 'La imagen adjunta está vacía o dañada.' };
    }
    if (buffer.length > QUOTE_MAX_LOGO_BYTES) {
        return {
            ok: false,
            status: 400,
            error: 'La imagen adjunta supera el límite máximo permitido de 5 MB.'
        };
    }

    // Si Supabase Storage está configurado, subir al bucket público quotes-logos
    if (SUPABASE_URL && SUPABASE_STORAGE_KEY) {
        try {
            const safeQuoteSlug = String(quoteId || 'quote').replace(/[^a-zA-Z0-9_-]/g, '');
            const objectPath = `${safeQuoteSlug}-${Date.now()}.${ext}`;
            const uploadEndpoint = `${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(SUPABASE_QUOTES_BUCKET)}/${objectPath}`;
            const uploadRes = await fetch(uploadEndpoint, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${SUPABASE_STORAGE_KEY}`,
                    apikey: SUPABASE_STORAGE_KEY,
                    'Content-Type': mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
                    'x-upsert': 'true'
                },
                body: buffer
            });
            if (uploadRes.ok) {
                const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${encodeURIComponent(SUPABASE_QUOTES_BUCKET)}/${objectPath}`;
                return {
                    ok: true,
                    logoUrl: publicUrl,
                    logoName: cleanLogoName || objectPath
                };
            }
            const errText = await uploadRes.text().catch(() => '');
            console.warn('[Supabase Storage quotes-logos] Fallback a PostgreSQL:', uploadRes.status, errText);
        } catch (storageErr) {
            console.warn('[Supabase Storage quotes-logos] Error de red, usando almacenamiento en PostgreSQL:', storageErr.message);
        }
    }

    // Almacenamiento persistente en PostgreSQL (public.quotes.logo_url) compatible con Vercel serverless
    return {
        ok: true,
        logoUrl: `data:${mimeType === 'image/jpg' ? 'image/jpeg' : mimeType};base64,${base64Body}`,
        logoName: cleanLogoName || `${quoteId}.${ext}`
    };
}

async function listQuotesFromStore() {
    if (IS_SUPABASE_CONFIGURED && dbPool) {
        await ensureQuotesTableReady();
        const { rows } = await dbPool.query(
            'SELECT * FROM public.quotes ORDER BY created_at DESC LIMIT 200'
        );
        return rows.map(mapQuoteRowToRecord);
    }
    return readJsonArray(QUOTES_FILE, []).map(mapQuoteRowToRecord);
}

async function insertQuoteIntoStore(quoteData) {
    const normalized = mapQuoteRowToRecord(quoteData);

    if (IS_SUPABASE_CONFIGURED && dbPool) {
        await ensureQuotesTableReady();
        const { rows } = await dbPool.query(
            `INSERT INTO public.quotes (
                quote_id, name, email, category, quantity, notes, logo_url, logo_name, status, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING *`,
            [
                normalized.quoteId,
                normalized.name,
                normalized.email,
                normalized.category,
                normalized.quantity,
                normalized.notes,
                normalized.logo_url,
                normalized.logo_name,
                normalized.status,
                normalized.createdAt
            ]
        );
        return rows.length > 0 ? mapQuoteRowToRecord(rows[0]) : normalized;
    }

    if (!IS_SERVERLESS) {
        const quotes = readJsonArray(QUOTES_FILE, []);
        quotes.unshift(normalized);
        writeJsonArray(QUOTES_FILE, quotes);
    }
    return normalized;
}

app.get('/api/quotes', requireRole(['Administrador', 'Diseñador', 'Ventas']), async (req, res) => {
    try {
        const quotes = await listQuotesFromStore();
        return res.status(200).json(quotes);
    } catch (error) {
        console.error('[Supabase Quotes Error] Error en GET /api/quotes:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudieron consultar las solicitudes de cotización en Supabase.'
        });
    }
});

app.post('/api/quotes', async (req, res) => {
    try {
        const { name, email, category, quantity, notes, details, logoDataUrl, logoUrl, logo_url, logoName, logo_name } = req.body || {};

        const cleanName = String(name || '').trim();
        const cleanEmail = String(email || '').trim();
        const cleanCategory = String(category || '').trim();
        const cleanNotes = String(notes || details || '').trim();
        const parsedQty = Math.max(1, parseInt(quantity, 10) || 1);

        if (!cleanName || !cleanEmail || !cleanCategory || !cleanNotes) {
            return res.status(400).json({
                success: false,
                error: 'Completa nombre, correo, categoría y detalles de tu cotización.'
            });
        }

        const quoteId = `COT-2026-${Math.floor(1000 + Math.random() * 9000)}`;
        const logoResult = await validateAndStoreQuoteLogo({
            logoDataUrl,
            logoUrl: logoUrl || logo_url || null,
            logoName: logoName || logo_name || null,
            quoteId
        });

        if (!logoResult.ok) {
            return res.status(logoResult.status || 400).json({
                success: false,
                error: logoResult.error
            });
        }

        const savedQuote = await insertQuoteIntoStore({
            quoteId,
            name: cleanName,
            email: cleanEmail,
            category: cleanCategory,
            quantity: parsedQty,
            notes: cleanNotes,
            logo_url: logoResult.logoUrl,
            logo_name: logoResult.logoName,
            status: 'Cotización',
            createdAt: new Date().toISOString()
        });

        return res.status(201).json({
            success: true,
            quoteId: savedQuote.quoteId,
            quote: savedQuote
        });
    } catch (error) {
        console.error('[Supabase Quotes Error] Error en POST /api/quotes:', error);
        return res.status(500).json({
            success: false,
            error: 'No se pudo guardar la solicitud de cotización en la base de datos.'
        });
    }
});

// Escuchar únicamente cuando se ejecuta directamente como servidor standalone (Local / EC2)
if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`==================================================================`);
        console.log(`  EXODO BORDADOS — Backend Activo en Puerto ${PORT}`);
        console.log(`  App URL:         ${APP_URL}`);
        console.log(`  Base de Datos:   ${IS_SUPABASE_CONFIGURED ? 'Supabase PostgreSQL (SSL)' : 'Local JSON Fallback (Configura DATABASE_URL en .env)'}`);
        console.log(`  Mercado Pago:    ${IS_MP_CONFIGURED ? 'SDK Oficial Activo' : 'Modo Sandbox Local (Configura MP_ACCESS_TOKEN en .env)'}`);
        console.log(`  Frontend Home:   ${APP_URL}/home/index.html`);
        console.log(`  Panel Admin:     ${APP_URL}/admin/admin.html`);
        console.log(`  Estudio 3D:      ${APP_URL}/Models/models.html`);
        console.log(`  Checkout Login:  ${APP_URL}/login/login.html`);
        console.log(`  Healthcheck API: ${APP_URL}/api/health`);
        console.log(`==================================================================`);
    });
}

// Exportar instancia de Express para compatibilidad serverless con Vercel
module.exports = app;
