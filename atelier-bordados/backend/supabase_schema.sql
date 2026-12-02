-- =============================================================================
-- EXODO BORDADOS — Esquema PostgreSQL para Supabase
-- Ejecutar este script completo en el SQL Editor de Supabase
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. TABLA DE USUARIOS (Clientes, Personal y Administrador)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(150) NOT NULL,
    full_name TEXT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NULL,
    role TEXT NOT NULL DEFAULT 'cliente'
        CHECK (role IN ('Administrador', 'admin', 'Diseñador', 'Producción', 'Ventas', 'Cliente', 'cliente')),
    provider VARCHAR(50) NOT NULL DEFAULT 'local',
    auth_provider VARCHAR(50) NOT NULL DEFAULT 'local'
        CHECK (auth_provider IN ('local', 'google')),
    google_id TEXT UNIQUE NULL,
    avatar_url TEXT NULL,
    google_oauth_disabled BOOLEAN NOT NULL DEFAULT FALSE,
    billing_name TEXT NULL,
    phone TEXT NULL,
    address TEXT NULL,
    rfc TEXT NULL,
    razon_social TEXT NULL,
    codigo_postal VARCHAR(15) NULL,
    regimen_fiscal TEXT NULL,
    billing_razon_social VARCHAR(255) NULL,
    billing_rfc VARCHAR(20) NULL,
    billing_email VARCHAR(255) NULL,
    billing_address TEXT NULL,
    billing_fiscal_address TEXT NULL,
    billing_postal_code VARCHAR(15) NULL,
    billing JSONB DEFAULT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Regla crítica: Ninguna cuenta con rol Administrador puede vincularse a Google OAuth
    CONSTRAINT chk_admin_isolated_from_google CHECK (
        role <> 'Administrador'
        OR (google_id IS NULL AND auth_provider = 'local' AND google_oauth_disabled = TRUE)
    )
);

-- Migraciones idempotentes RF-03 para perfil y facturación de clientes en public.users
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS rfc TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS razon_social TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS codigo_postal VARCHAR(15);
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS regimen_fiscal TEXT;

CREATE INDEX IF NOT EXISTS idx_users_email_lower ON public.users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_role ON public.users (role);

-- 2. TABLA DE PEDIDOS (Gestión de Producción y Taller)
CREATE TABLE IF NOT EXISTS public.orders (
    id BIGSERIAL PRIMARY KEY,
    folio VARCHAR(32) UNIQUE NOT NULL,
    customer_name VARCHAR(150) NOT NULL,
    customer_email VARCHAR(255) NOT NULL,
    customer_role VARCHAR(50) NOT NULL DEFAULT 'Cliente',
    billing JSONB DEFAULT NULL,
    items JSONB NOT NULL DEFAULT '[]'::jsonb,
    subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
    discount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    tax NUMERIC(12, 2) NOT NULL DEFAULT 0,
    total NUMERIC(12, 2) NOT NULL DEFAULT 0,
    coupon_code VARCHAR(50) DEFAULT NULL,
    payment_method VARCHAR(50) NOT NULL DEFAULT 'branch',
    payment_status VARCHAR(80) NOT NULL DEFAULT 'PENDIENTE_PAGO_SUCURSAL',
    payment_details JSONB DEFAULT NULL,
    production_stage VARCHAR(60) NOT NULL DEFAULT 'Cotización'
        CHECK (production_stage IN (
            'Cotización',
            'Diseño aprobado',
            'En producción',
            'En bordado o impresión',
            'Empaque',
            'Enviado',
            'Entregado'
        )),
    status VARCHAR(60) NOT NULL DEFAULT 'Cotización'
        CHECK (status IN (
            'Cotización',
            'Diseño aprobado',
            'En producción',
            'En bordado o impresión',
            'Empaque',
            'Enviado',
            'Entregado'
        )),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Migraciones idempotentes para RF-09 (7 etapas oficiales en status y production_stage + updated_at)
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_production_stage_check;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS status VARCHAR(60) NOT NULL DEFAULT 'Cotización';
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
UPDATE public.orders SET production_stage = 'En bordado o impresión' WHERE production_stage = 'Bordado/Impresión';
UPDATE public.orders SET status = production_stage WHERE status IS NULL OR status = '' OR status = 'Bordado/Impresión';
ALTER TABLE public.orders ADD CONSTRAINT orders_production_stage_check CHECK (
    production_stage IN (
        'Cotización', 'Diseño aprobado', 'En producción',
        'En bordado o impresión', 'Empaque', 'Enviado', 'Entregado'
    )
);
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check CHECK (
    status IN (
        'Cotización', 'Diseño aprobado', 'En producción',
        'En bordado o impresión', 'Empaque', 'Enviado', 'Entregado'
    )
);

CREATE INDEX IF NOT EXISTS idx_orders_folio ON public.orders (folio);
CREATE INDEX IF NOT EXISTS idx_orders_stage ON public.orders (production_stage);
CREATE INDEX IF NOT EXISTS idx_orders_status ON public.orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_customer_email_lower ON public.orders (LOWER(customer_email));
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON public.orders (created_at DESC);

-- 2B. TABLA DE CUPONES DE DESCUENTO (Validación en servidor y Checkout)
CREATE TABLE IF NOT EXISTS public.coupons (
    code VARCHAR(50) PRIMARY KEY,
    discount_type VARCHAR(20) NOT NULL DEFAULT 'percentage'
        CHECK (discount_type IN ('percentage', 'fixed')),
    discount_value NUMERIC(12, 2) NOT NULL DEFAULT 0,
    min_subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    expires_at TIMESTAMPTZ DEFAULT '2027-12-31T23:59:59.000Z',
    description TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coupons_active ON public.coupons (active);

-- 2C. TABLA DE SOLICITUDES DE COTIZACIÓN ESPECIAL (Con logo o imagen de referencia opcional)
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

-- Migración idempotente en caso de que la tabla ya existiera previamente
ALTER TABLE public.quotes ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE public.quotes ADD COLUMN IF NOT EXISTS logo_name VARCHAR(255);

CREATE INDEX IF NOT EXISTS idx_quotes_created_at ON public.quotes (created_at DESC);

-- 2D. TABLA DE PRODUCTOS Y SERVICIOS (RF-01 — Catálogo público + Gestión CRUD)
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

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS image_url TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS min_stock INTEGER NOT NULL DEFAULT 5;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS model3d TEXT NOT NULL DEFAULT 'none';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_products_category ON public.products (category);
CREATE INDEX IF NOT EXISTS idx_products_active ON public.products (is_active);

-- Seed inicial seguro de productos (solo inserta si el ID no existe)
INSERT INTO public.products (id, name, description, category, price, image_url, stock, min_stock, is_active, model3d) VALUES
    ('PRD-01', 'Camisa Manga Larga Oxford', 'Algodón Egipcio 100% con cuello estructurado.', 'Bordado en playeras', 890.00, NULL, 45, 10, TRUE, 'long-shirt'),
    ('PRD-02', 'Camisa Manga Corta', 'Popelina fina respirable de corte contemporáneo.', 'Bordado en playeras', 790.00, NULL, 40, 10, TRUE, 'short-shirt'),
    ('PRD-03', 'Playera Crewneck Heavyweight', 'Jersey peinado 280 GSM.', 'Bordado en playeras', 520.00, NULL, 120, 25, TRUE, 'tshirt'),
    ('PRD-04', 'Playera Tipo Polo Piqué', 'Tejido piqué doble panal.', 'Bordado en playeras', 650.00, NULL, 65, 15, TRUE, 'polo'),
    ('PRD-05', 'Hoodie Boxy 450 GSM', 'Felpa francesa pesada.', 'Bordado en playeras', 1150.00, NULL, 30, 8, TRUE, 'hoodie'),
    ('PRD-06', 'Gorra Estructurada 6 Paneles', 'Sarga de algodón cepillado.', 'Bordado en gorras', 450.00, NULL, 85, 20, TRUE, 'cap'),
    ('PRD-07', 'Gorro Beanie Fisherman', 'Tejido de punto acanalado.', 'Bordado en gorras', 420.00, NULL, 50, 12, TRUE, 'beanie'),
    ('PRD-08', 'Taza Cerámica Personalizada 11oz', 'Sublimación HD resistente al microondas.', 'Tazas personalizadas', 180.00, NULL, 160, 30, TRUE, 'none'),
    ('PRD-09', 'Vaso Térmico Acero 20oz', 'Grabado láser o impresión UV de alta durabilidad.', 'Vasos personalizados', 320.00, NULL, 45, 12, TRUE, 'none'),
    ('PRD-10', 'Tarjetas de Presentación (100 pzas)', 'Papel couché 350g con laminado mate.', 'Tarjetas de presentación', 290.00, NULL, 80, 15, TRUE, 'none'),
    ('PRD-11', 'Lona Publicitaria Front 13oz (m²)', 'Impresión gran formato resistente a exterior.', 'Lonas publicitarias', 220.00, NULL, 55, 10, TRUE, 'none'),
    ('PRD-12', 'Plumas y Artículos Promocionales (50 pzas)', 'Serigrafía a 1 tinta para eventos o empresas.', 'Artículos promocionales', 650.00, NULL, 40, 10, TRUE, 'none'),
    ('PRD-13', 'Pulsera Bordada (Prueba MP)', 'Pulsera textil tejida ajustable de $1 MXN para pruebas de Mercado Pago.', 'Artículos promocionales', 1.00, NULL, 200, 10, TRUE, 'wristband'),
    ('PRD-14', 'Impresión DTF / Vinil Textil Full-Color (Pliego)', 'Transferencia digital HD de alta adherencia y tacto suave.', 'Impresión digital', 195.00, NULL, 90, 20, TRUE, 'none')
ON CONFLICT (id) DO NOTHING;

-- 2E. TABLA DE MATERIALES E INSUMOS DE INVENTARIO (RF-11)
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

ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'Insumos de taller';
ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS unit TEXT NOT NULL DEFAULT 'pzas';
ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS min_stock INTEGER NOT NULL DEFAULT 5;
ALTER TABLE public.inventory_materials ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Seed inicial seguro de materiales de taller (solo si la tabla está vacía, usando IDs reales de la BD)
INSERT INTO public.inventory_materials (name, category, unit, stock, min_stock)
SELECT v.name, v.category, v.unit, v.stock, v.min_stock
FROM (VALUES
    ('Conos de Hilo Bordado Rayón (Surtido)', 'Bordado', 'conos', 60, 15),
    ('Tinta DTF / Sublimación CMYK + Blanco', 'Impresión digital', 'litros', 12, 4),
    ('Vinil Textil Termoadhesivo PU', 'Impresión digital', 'metros', 45, 15),
    ('Papel Transfer / Film DTF A3', 'Impresión digital', 'pzas', 180, 40),
    ('Rollo Lona Frontlit 13 oz', 'Lonas publicitarias', 'rollos', 10, 3),
    ('Entretela / Backing para Bordado', 'Bordado', 'metros', 35, 10)
) AS v(name, category, unit, stock, min_stock)
WHERE NOT EXISTS (SELECT 1 FROM public.inventory_materials LIMIT 1);

-- Seed de cupones iniciales en Supabase
INSERT INTO public.coupons (
    code,
    discount_type,
    discount_value,
    min_subtotal,
    active,
    expires_at,
    description
) VALUES
    ('EXODO10', 'percentage', 10, 0, TRUE, '2027-12-31T23:59:59.000Z', '10% de descuento en tu pedido personalizado'),
    ('ATELIER150', 'fixed', 150, 600, TRUE, '2027-12-31T23:59:59.000Z', '$150 MXN de descuento en compras desde $600 MXN'),
    ('MAYOREO20', 'percentage', 20, 2000, TRUE, '2027-12-31T23:59:59.000Z', '20% de descuento en pedidos de mayoreo desde $2,000 MXN'),
    ('EXPIRADO50', 'percentage', 50, 0, TRUE, '2025-01-01T00:00:00.000Z', 'Cupón de prueba vencido')
ON CONFLICT (code) DO UPDATE SET
    discount_type = EXCLUDED.discount_type,
    discount_value = EXCLUDED.discount_value,
    min_subtotal = EXCLUDED.min_subtotal,
    active = EXCLUDED.active,
    expires_at = EXCLUDED.expires_at,
    description = EXCLUDED.description,
    updated_at = NOW();

-- 3. SEED DE CUENTA EXCLUSIVA DE ADMINISTRADOR
-- Nota de seguridad: La contraseña se almacena exclusivamente como hash criptográfico (scrypt 64-byte)
-- con google_id = NULL, auth_provider = 'local' y google_oauth_disabled = TRUE.
INSERT INTO public.users (
    name,
    full_name,
    email,
    password_hash,
    role,
    provider,
    auth_provider,
    google_id,
    google_oauth_disabled,
    billing
) VALUES (
    'Administrador General Éxodo',
    'Administrador General Éxodo',
    'Admin1Sup@exodoadmin1.com',
    'e8a4f2c91b7d3056a9c2e4f180b3d7a5:cca5076d361c7b272ec55d2215601cf36f84a64fbcc12f332b52ef488f3cad10e3074cda2bb4702aa76ec91c16a376602fd681fe1c22e296c746e285b09d1d79',
    'Administrador',
    'local',
    'local',
    NULL,
    TRUE,
    NULL
)
ON CONFLICT (email) DO UPDATE SET
    password_hash = EXCLUDED.password_hash,
    role = 'Administrador',
    provider = 'local',
    auth_provider = 'local',
    google_id = NULL,
    google_oauth_disabled = TRUE,
    updated_at = NOW();

-- 4. SEED DE PEDIDOS INICIALES PARA PRUEBAS EN EL PANEL ADMINISTRATIVO
INSERT INTO public.orders (
    folio,
    customer_name,
    customer_email,
    customer_role,
    billing,
    items,
    subtotal,
    discount,
    tax,
    total,
    coupon_code,
    payment_method,
    payment_status,
    payment_details,
    production_stage,
    created_at
) VALUES
(
    'AH-2026-5250',
    'Valeria Montes de Oca',
    'valeria.montes@corporativomx.com',
    'Cliente',
    '{
        "razonSocial": "Corporativo Textil Montes S.A. de C.V.",
        "rfc": "CTM210415AB9",
        "billingEmail": "facturacion@corporativomx.com",
        "fiscalAddress": "Av. Paseo de la Reforma 412, Piso 8, Cuauhtémoc, CDMX",
        "postalCode": "06600"
    }'::jsonb,
    '[
        {
            "itemIndex": 1,
            "garmentType": "long-shirt",
            "garmentName": "Camisa Manga Larga Oxford",
            "technique": "embroidery",
            "techniqueName": "Bordado 3D de Alta Precisión",
            "unitPrice": 890,
            "quantity": 2,
            "lineTotal": 1780,
            "fabricColor": "#5c242b",
            "fabricColorName": "Vino Burdeos",
            "stitchDensity": 3,
            "stitchCount": 5907,
            "printAreaCm2": 85,
            "embroideryImageUrl": "/api/uploads/AH-2026-5250.png"
        }
    ]'::jsonb,
    1780.00,
    178.00,
    256.32,
    1858.32,
    'EXODO10',
    'card',
    'PAGADO',
    '{
        "method": "card",
        "methodLabel": "Tarjeta de Crédito / Débito",
        "status": "PAGADO",
        "reference": "REF-AH-2026-5250",
        "cardLast4": "4821",
        "cardHolder": "VALERIA MONTES"
    }'::jsonb,
    'Empaque',
    '2026-11-23T23:58:30.074Z'
),
(
    'AH-2026-7814',
    'Sebastián Cárdenas',
    'scardenas@studionorte.mx',
    'Cliente',
    '{
        "razonSocial": "Studio Norte Diseño S.C.",
        "rfc": "SND190822KL4",
        "billingEmail": "contabilidad@studionorte.mx",
        "fiscalAddress": "Calz. del Valle 350, San Pedro Garza García, N.L.",
        "postalCode": "66220"
    }'::jsonb,
    '[
        {
            "itemIndex": 1,
            "garmentType": "hoodie",
            "garmentName": "Hoodie Boxy 450 GSM",
            "technique": "embroidery",
            "techniqueName": "Bordado 3D de Alta Precisión",
            "unitPrice": 1150,
            "quantity": 4,
            "lineTotal": 4600,
            "fabricColor": "#1b2432",
            "fabricColorName": "Azul Medianoche",
            "stitchDensity": 4,
            "stitchCount": 7420,
            "printAreaCm2": 110,
            "embroideryImageUrl": null
        },
        {
            "itemIndex": 2,
            "garmentType": "cap",
            "garmentName": "Gorra Estructurada 6 Paneles",
            "technique": "embroidery",
            "techniqueName": "Bordado Frontal Alto Relieve",
            "unitPrice": 450,
            "quantity": 4,
            "lineTotal": 1800,
            "fabricColor": "#181818",
            "fabricColorName": "Negro Ónix",
            "stitchDensity": 3,
            "stitchCount": 4100,
            "printAreaCm2": 48,
            "embroideryImageUrl": null
        }
    ]'::jsonb,
    6400.00,
    1280.00,
    819.20,
    5939.20,
    'MAYOREO20',
    'transfer',
    'PENDIENTE_COMPROBANTE_SPEI',
    '{
        "method": "transfer",
        "methodLabel": "Transferencia SPEI",
        "status": "PENDIENTE_COMPROBANTE_SPEI",
        "reference": "SPEI-7814-EXODO"
    }'::jsonb,
    'En bordado o impresión',
    '2026-11-25T16:20:00.000Z'
),
(
    'AH-2026-9042',
    'Mariana Villarreal',
    'mariana.v@boutiqueaura.com',
    'Cliente',
    NULL,
    '[
        {
            "itemIndex": 1,
            "garmentType": "polo",
            "garmentName": "Playera Tipo Polo Piqué",
            "technique": "embroidery",
            "techniqueName": "Bordado Institucional Pecho",
            "unitPrice": 650,
            "quantity": 3,
            "lineTotal": 1950,
            "fabricColor": "#f4f1ea",
            "fabricColorName": "Marfil Crudo",
            "stitchDensity": 3,
            "stitchCount": 3850,
            "printAreaCm2": 64,
            "embroideryImageUrl": null
        }
    ]'::jsonb,
    1950.00,
    150.00,
    288.00,
    2088.00,
    'ATELIER150',
    'paypal',
    'PAGADO',
    '{
        "method": "paypal",
        "methodLabel": "PayPal Express",
        "status": "PAGADO",
        "reference": "PP-9042-EXODO",
        "paypalEmail": "mariana.v@boutiqueaura.com"
    }'::jsonb,
    'Cotización',
    '2026-11-26T14:10:00.000Z'
)
ON CONFLICT (folio) DO NOTHING;
