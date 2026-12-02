/**
 * EXODO — Home: Selector de Técnica (Bordado 3D vs Estampado HD) + Laboratorio Comparador IA
 * Sincroniza el estado con ../Models/models.html y ../login/login.html mediante localStorage.
 * Optimizaciones:
 * - Redimensionamiento automático de imágenes subidas (máx 512px) para evitar tirones de CPU/RAM.
 * - Lienzo offscreen reutilizable (sharedHomeSourceCanvas) y exportación Base64 diferida en idle.
 * - Prefetch inteligente de archivos 3D (.gltf / .bin) al pasar el cursor sobre tarjetas del catálogo.
 */

const homeState = {
    garmentType: 'long-shirt',
    garmentName: 'Camisa Manga Larga Oxford',
    basePrice: 890,
    price: 890,
    fabricColor: '#1c1c1e',
    fabricColorName: 'Negro Ónix',
    technique: 'embroidery', // 'embroidery' | 'print'
    techniqueName: 'Bordado 3D de Alta Precisión',
    logoX: 0.22,
    logoY: 0.20,
    logoScale: 0.26,
    stitchDensity: 3,
    removeWhiteBg: true,
    stitchCount: 4200,
    printAreaCm2: 85,
    rawLogoDataUrl: null,
    embroideryDataUrl: null
};

const PREFETCH_GLTF_MAP = {
    'long-shirt': ['../assets/models/long-shirt.gltf', '../assets/models/long-shirt.bin'],
    'tshirt': ['../assets/models/tshirt.gltf', '../assets/models/tshirt.bin'],
    'polo': ['../assets/models/polo.gltf', '../assets/models/polo.bin'],
    'cap': ['../assets/models/cap.gltf', '../assets/models/cap.bin']
};
const prefetchedUrls = new Set();

let currentHomeImage = null;
let sharedHomeSourceCanvas = null;
let deferredSaveTimer = null;

document.addEventListener('DOMContentLoaded', () => {
    sharedHomeSourceCanvas = document.createElement('canvas');
    sharedHomeSourceCanvas.width = 260;
    sharedHomeSourceCanvas.height = 260;

    loadExistingOrderState();
    initHomeDefaultLogo();
    initHomeEvents();
    syncHomeCartBadge();
    if (window.ExodoAuth) {
        window.ExodoAuth.renderAllNavbarAuthSlots();
        window.ExodoAuth.maybeOpenInitialModal();
    }
    handleResponsiveViewport();
    window.addEventListener('resize', handleResponsiveViewport, { passive: true });
});

function prefetchGarmentAssets(garmentType) {
    const urls = PREFETCH_GLTF_MAP[garmentType];
    if (!urls) return;
    urls.forEach((url) => {
        if (prefetchedUrls.has(url)) return;
        prefetchedUrls.add(url);
        fetch(url, { method: 'GET', credentials: 'same-origin' }).catch(() => {});
    });
}

function downsampleHomeImage(imgElement, maxDim = 512) {
    const w = imgElement.naturalWidth || imgElement.width || 260;
    const h = imgElement.naturalHeight || imgElement.height || 260;
    if (w <= maxDim && h <= maxDim) return imgElement;

    const scale = Math.min(maxDim / w, maxDim / h);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(imgElement, 0, 0, c.width, c.height);
    return c;
}

function syncHomeCartBadge() {
    const cta = document.querySelector('.nav-cta');
    if (!cta) return;
    try {
        const raw = localStorage.getItem('cartItems');
        const items = raw ? JSON.parse(raw) : [];
        if (Array.isArray(items) && items.length > 0) {
            const totalQty = items.reduce((acc, item) => acc + (parseInt(item.quantity, 10) || 1), 0);
            cta.textContent = `Mi Carrito (${totalQty}) →`;
        }
    } catch (_) {}
}

function handleResponsiveViewport() {
    const container = document.getElementById('canvas3d-wrapper');
    if (container && window.camera && window.renderer) {
        const w = container.clientWidth || window.innerWidth;
        const h = container.clientHeight || 340;
        window.camera.aspect = w / h;
        window.camera.position.z = window.innerWidth < 768 ? 5.4 : 4.2;
        window.camera.updateProjectionMatrix();
        window.renderer.setSize(w, h);
    }
}

function loadExistingOrderState() {
    try {
        const raw = localStorage.getItem('atelier_custom_order');
        if (!raw) return;
        const saved = JSON.parse(raw);
        Object.assign(homeState, saved);
        if (saved.technique) {
            selectTechniqueOnHome(saved.technique, false);
        }
    } catch (err) {
        console.warn('Estado nuevo iniciado en Home');
    }
}

function initHomeDefaultLogo() {
    if (homeState.rawLogoDataUrl) {
        const savedImg = new Image();
        savedImg.onload = () => {
            const optimized = downsampleHomeImage(savedImg, 512);
            currentHomeImage = optimized;
            runDualAIComparison(optimized);
        };
        savedImg.src = homeState.rawLogoDataUrl;
        return;
    }

    const temp = document.createElement('canvas');
    temp.width = 260;
    temp.height = 260;
    const tCtx = temp.getContext('2d');

    tCtx.strokeStyle = '#C8A46E';
    tCtx.lineWidth = 14;
    tCtx.beginPath();
    tCtx.arc(130, 130, 88, 0, Math.PI * 2);
    tCtx.stroke();

    tCtx.fillStyle = '#C8A46E';
    tCtx.font = 'bold 94px Georgia';
    tCtx.textAlign = 'center';
    tCtx.textBaseline = 'middle';
    tCtx.fillText('AH', 130, 134);

    currentHomeImage = temp;
    runDualAIComparison(temp);
}

/**
 * Procesa la imagen simultáneamente en ambos motores (Bordado 3D y Estampado HD)
 * reutilizando el canvas offscreen y difiriendo la serialización Base64.
 */
function runDualAIComparison(imgElement) {
    const size = 260;
    const srcCtx = sharedHomeSourceCanvas.getContext('2d');
    srcCtx.clearRect(0, 0, size, size);

    const imgW = imgElement.width || imgElement.naturalWidth || size;
    const imgH = imgElement.height || imgElement.naturalHeight || size;
    const scale = Math.min((size - 28) / imgW, (size - 28) / imgH);
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    const offsetX = (size - drawW) / 2;
    const offsetY = (size - drawH) / 2;

    srcCtx.drawImage(imgElement, offsetX, offsetY, drawW, drawH);
    const imgDataObj = srcCtx.getImageData(0, 0, size, size);
    const data = imgDataObj.data;

    // 1. Remoción inteligente de fondo blanco si está activa
    const colorBuckets = new Set();
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (homeState.removeWhiteBg && r > 240 && g > 240 && b > 240) {
            data[i + 3] = 0;
        }
        if (data[i + 3] > 45) {
            colorBuckets.add(`${Math.floor(r / 32)}-${Math.floor(g / 32)}-${Math.floor(b / 32)}`);
        }
    }
    srcCtx.putImageData(imgDataObj, 0, 0);

    // 2. Renderizar Vista Previa BORDADO 3D IA
    const embCanvas = document.getElementById('home-embroidery-canvas');
    const embCtx = embCanvas.getContext('2d');
    embCtx.clearRect(0, 0, size, size);
    embCtx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    embCtx.shadowBlur = 2;
    embCtx.shadowOffsetX = 1;
    embCtx.shadowOffsetY = 1;

    const step = 3;
    let stitches = 0;
    embCtx.lineWidth = step * 0.8;
    embCtx.lineCap = 'round';

    for (let y = 0; y < size; y += step) {
        for (let x = 0; x < size; x += step) {
            const idx = (y * size + x) * 4;
            const a = data[idx + 3];
            if (a > 45) {
                stitches++;
                const shine = ((x + y) % 6 === 0) ? 20 : -12;
                const r = Math.min(255, Math.max(0, data[idx] + shine));
                const g = Math.min(255, Math.max(0, data[idx + 1] + shine));
                const b = Math.min(255, Math.max(0, data[idx + 2] + shine));

                embCtx.strokeStyle = `rgb(${r},${g},${b})`;
                const jitter = Math.sin(x * 0.5 + y * 0.3) * 0.8;
                embCtx.beginPath();
                embCtx.moveTo(x - step * 0.45, y - step * 0.35 + jitter);
                embCtx.lineTo(x + step * 0.45, y + step * 0.35 - jitter);
                embCtx.stroke();
            }
        }
    }

    homeState.stitchCount = Math.max(1200, stitches * 3);
    document.getElementById('home-stitch-badge').textContent = `~${homeState.stitchCount.toLocaleString()} puntadas`;

    // 3. Renderizar Vista Previa ESTAMPADO HD IA
    const printCanvas = document.getElementById('home-print-canvas');
    const printCtx = printCanvas.getContext('2d');
    printCtx.clearRect(0, 0, size, size);
    printCtx.drawImage(sharedHomeSourceCanvas, 0, 0);

    const pDataObj = printCtx.getImageData(0, 0, size, size);
    const pData = pDataObj.data;
    for (let i = 0; i < pData.length; i += 4) {
        if (pData[i + 3] > 40) {
            pData[i] = Math.min(255, Math.round(pData[i] * 1.05));
            pData[i + 1] = Math.min(255, Math.round(pData[i + 1] * 1.05));
            pData[i + 2] = Math.min(255, Math.round(pData[i + 2] * 1.05));
        }
    }
    printCtx.putImageData(pDataObj, 0, 0);

    // 4. Diagnóstico IA automático según número de colores/degradados
    const tones = colorBuckets.size;
    const verdictEl = document.getElementById('home-ai-verdict');
    const explainEl = document.getElementById('home-ai-explanation');

    if (tones > 25) {
        verdictEl.textContent = `IA recomienda: Estampado HD (${tones} tonos)`;
        explainEl.innerHTML = `<strong>Diagnóstico IA:</strong> Tu imagen contiene degradados o alta riqueza cromática (${tones} variaciones tonales). En <strong>Estampado HD (DTF)</strong> conservará cada detalle fotográfico; en <strong>Bordado 3D</strong> se sintetizará en hilos sólidos con relieve artesanal.`;
    } else {
        verdictEl.textContent = `IA recomienda: Bordado 3D o Serigrafía`;
        explainEl.innerHTML = `<strong>Diagnóstico IA:</strong> Diseño de contornos definidos y colores sólidos. Luce extraordinario en <strong>Bordado 3D</strong> con relieve de hilo rayon o en <strong>Estampado Serigráfico</strong> de acabado mate.`;
    }

    scheduleSaveHomeState();
}

function selectTechniqueOnHome(tech, persist = true) {
    homeState.technique = tech;
    homeState.techniqueName = tech === 'embroidery'
        ? 'Bordado 3D de Alta Precisión'
        : 'Estampado Serigráfico / DTF HD';

    document.querySelectorAll('.technique-choice-card').forEach(card => {
        const isCurrent = card.dataset.technique === tech;
        card.classList.toggle('active', isCurrent);
        const check = card.querySelector('.tc-check');
        if (check) check.textContent = isCurrent ? '✓ Seleccionado' : 'Seleccionar';
    });

    document.querySelectorAll('.comp-panel').forEach(panel => {
        panel.classList.toggle('active', panel.dataset.selectTech === tech);
    });

    if (persist) scheduleSaveHomeState();
}

function saveHomeStateNow() {
    clearTimeout(deferredSaveTimer);
    const embCanvas = document.getElementById('home-embroidery-canvas');
    const printCanvas = document.getElementById('home-print-canvas');
    if (embCanvas && printCanvas) {
        homeState.embroideryDataUrl = (homeState.technique === 'embroidery' ? embCanvas : printCanvas).toDataURL('image/png');
    }
    localStorage.setItem('atelier_custom_order', JSON.stringify(homeState));
}

function scheduleSaveHomeState() {
    clearTimeout(deferredSaveTimer);
    deferredSaveTimer = setTimeout(() => {
        if ('requestIdleCallback' in window) {
            window.requestIdleCallback(() => saveHomeStateNow(), { timeout: 1000 });
        } else {
            saveHomeStateNow();
        }
    }, 250);
}

function initHomeEvents() {
    document.querySelectorAll('.technique-choice-card').forEach(card => {
        card.addEventListener('click', () => {
            selectTechniqueOnHome(card.dataset.technique);
        });
    });

    document.querySelectorAll('.comp-panel').forEach(panel => {
        panel.addEventListener('click', () => {
            selectTechniqueOnHome(panel.dataset.selectTech);
        });
    });

    const uploadInput = document.getElementById('home-logo-upload');
    uploadInput.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = (ev) => {
            const img = new Image();
            img.onload = () => {
                const optimized = downsampleHomeImage(img, 512);
                currentHomeImage = optimized;
                homeState.rawLogoDataUrl = optimized.toDataURL
                    ? optimized.toDataURL('image/png')
                    : ev.target.result;
                runDualAIComparison(optimized);
            };
            img.src = ev.target.result;
        };
        reader.readAsDataURL(file);
    });

    document.getElementById('home-remove-bg').addEventListener('change', (e) => {
        homeState.removeWhiteBg = e.target.checked;
        if (currentHomeImage) {
            runDualAIComparison(currentHomeImage);
        }
    });

    document.querySelectorAll('.filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            const filter = btn.dataset.filter;

            document.querySelectorAll('.catalog-item').forEach(card => {
                const match = filter === 'all' || card.dataset.category === filter;
                card.classList.toggle('hidden-by-filter', !match);
            });
        });
    });

    document.querySelectorAll('.catalog-item').forEach(item => {
        if (item.dataset.garment) {
            item.addEventListener('pointerenter', () => {
                prefetchGarmentAssets(item.dataset.garment);
            }, { passive: true });
        }

        item.addEventListener('click', () => {
            if (item.dataset.garment) {
                homeState.garmentType = item.dataset.garment;
                saveHomeStateNow();
                window.location.href = `../Models/models.html?garment=${encodeURIComponent(item.dataset.garment)}`;
            } else {
                const quoteSection = document.getElementById('cotizacion');
                const notesField = document.getElementById('quote-notes');
                if (notesField) {
                    notesField.value = `Me interesa cotizar: ${item.dataset.productName} (Precio base ref: $${item.dataset.productPrice} MXN).`;
                }
                if (quoteSection) {
                    quoteSection.scrollIntoView({ behavior: 'smooth' });
                }
            }
        });
    });

    const goTo3dBtn = document.getElementById('go-to-3d-btn');
    if (goTo3dBtn) {
        goTo3dBtn.addEventListener('pointerenter', () => {
            prefetchGarmentAssets(homeState.garmentType || 'long-shirt');
        }, { passive: true });
        goTo3dBtn.addEventListener('click', () => {
            saveHomeStateNow();
        });
    }

    // Rastreo de pedidos por folio (GET /api/orders/:orderId)
    const trackingForm = document.getElementById('tracking-form');
    if (trackingForm) {
        trackingForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const folioInput = document.getElementById('tracking-folio-input').value.trim().toUpperCase();
            if (!folioInput) return;

            const resultBox = document.getElementById('tracking-result');
            const folioDisplay = document.getElementById('track-folio-display');
            const statusPill = document.getElementById('track-status-pill');
            const metaInfo = document.getElementById('track-garment-info');

            let foundOrder = null;
            try {
                const res = await fetch(`/api/orders/${encodeURIComponent(folioInput)}`);
                if (res.ok) {
                    const data = await res.json();
                    foundOrder = data.order || null;
                }
            } catch (_) {}

            resultBox.classList.remove('hidden');
            folioDisplay.textContent = folioInput;

            const stages = [
                'Cotización',
                'Diseño aprobado',
                'En producción',
                'En bordado o impresión',
                'Empaque',
                'Enviado',
                'Entregado'
            ];

            let currentStage = 'En producción';
            if (foundOrder) {
                const rawStatus = foundOrder.status || foundOrder.production_stage || 'En producción';
                currentStage = rawStatus === 'Bordado/Impresión' ? 'En bordado o impresión' : rawStatus;
                metaInfo.textContent = `Cliente: ${foundOrder.customer_name || foundOrder.user?.name || 'Cliente'} • Producto: ${foundOrder.order?.garmentName || 'Personalizado'} (${foundOrder.order?.techniqueName || 'Bordado'})`;
            } else {
                metaInfo.textContent = 'Mostrando estado estimado en taller. Verifica tu folio para consulta en vivo.';
            }

            statusPill.textContent = currentStage;
            const currentIdx = Math.max(0, stages.findIndex(s => s.toLowerCase() === currentStage.toLowerCase()));

            document.querySelectorAll('#production-steps-list li').forEach((li, idx) => {
                li.classList.remove('done', 'current');
                if (idx < currentIdx) li.classList.add('done');
                if (idx === currentIdx) li.classList.add('current');
            });
        });
    }

    // Formulario de Cotización Especial (POST /api/quotes) con imagen/logo opcional
    const quoteForm = document.getElementById('quote-form');
    if (quoteForm) {
        const QUOTE_MAX_LOGO_BYTES = 5 * 1024 * 1024; // 5 MB
        const ALLOWED_QUOTE_MIME = new Set([
            'image/jpeg',
            'image/jpg',
            'image/png',
            'image/webp',
            'image/svg+xml'
        ]);
        const ALLOWED_QUOTE_EXT = /\.(jpe?g|png|webp|svg)$/i;

        const logoInput = document.getElementById('quote-logo-input');
        const logoDropzone = document.getElementById('quote-logo-dropzone');
        const logoPreviewWrap = document.getElementById('quote-logo-preview-wrap');
        const logoThumb = document.getElementById('quote-logo-thumb');
        const logoFilename = document.getElementById('quote-logo-filename');
        const logoMeta = document.getElementById('quote-logo-meta');
        const logoChangeBtn = document.getElementById('quote-logo-change-btn');
        const logoRemoveBtn = document.getElementById('quote-logo-remove-btn');
        const logoErrorEl = document.getElementById('quote-logo-error');
        const quoteSubmitBtn = document.getElementById('quote-submit-btn');

        let quoteLogoState = {
            dataUrl: null,
            fileName: null,
            fileSize: 0,
            mimeType: null
        };

        const showQuoteLogoError = (msg) => {
            if (!logoErrorEl) return;
            if (!msg) {
                logoErrorEl.textContent = '';
                logoErrorEl.classList.add('hidden');
                return;
            }
            logoErrorEl.textContent = msg;
            logoErrorEl.classList.remove('hidden');
        };

        const clearQuoteLogo = () => {
            quoteLogoState = { dataUrl: null, fileName: null, fileSize: 0, mimeType: null };
            if (logoInput) logoInput.value = '';
            if (logoThumb) logoThumb.removeAttribute('src');
            if (logoFilename) logoFilename.textContent = '';
            if (logoMeta) logoMeta.textContent = '';
            if (logoPreviewWrap) logoPreviewWrap.classList.add('hidden');
            if (logoDropzone) logoDropzone.classList.remove('hidden');
            showQuoteLogoError('');
        };

        const formatFileSize = (bytes) => {
            if (bytes < 1024) return `${bytes} B`;
            if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
            return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
        };

        const optimizeRasterDataUrlIfNeeded = (rawDataUrl, mimeType) => {
            // Mantener SVG intacto y raster pequeños (< 2.5 MB en base64) intactos para máxima fidelidad
            if (mimeType === 'image/svg+xml' || rawDataUrl.length <= 2_600_000) {
                return Promise.resolve(rawDataUrl);
            }
            return new Promise((resolve, reject) => {
                const img = new Image();
                img.onload = () => {
                    const maxDim = 1800;
                    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
                    const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
                    const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';
                    ctx.drawImage(img, 0, 0, w, h);
                    const outputMime = mimeType === 'image/png' ? 'image/png' : 'image/webp';
                    const optimized = canvas.toDataURL(outputMime, 0.88);
                    // Si PNG optimizado sigue muy grande para límite serverless, usar WebP con transparencia
                    if (optimized.length > 3_200_000) {
                        resolve(canvas.toDataURL('image/webp', 0.84));
                    } else {
                        resolve(optimized);
                    }
                };
                img.onerror = () => reject(new Error('El archivo no es una imagen válida o está dañado.'));
                img.src = rawDataUrl;
            });
        };

        const handleQuoteLogoFile = async (file) => {
            showQuoteLogoError('');
            if (!file) return;

            const mime = String(file.type || '').toLowerCase();
            const validMime = mime ? ALLOWED_QUOTE_MIME.has(mime) : ALLOWED_QUOTE_EXT.test(file.name || '');
            const validExt = ALLOWED_QUOTE_EXT.test(file.name || '');

            if (!validMime || !validExt) {
                clearQuoteLogo();
                showQuoteLogoError('Formato no permitido. Sube únicamente una imagen en formato JPG, JPEG, PNG, WEBP o SVG.');
                return;
            }

            if (file.size > QUOTE_MAX_LOGO_BYTES) {
                clearQuoteLogo();
                showQuoteLogoError(`La imagen pesa ${formatFileSize(file.size)} y supera el límite máximo permitido de 5 MB.`);
                return;
            }

            try {
                const rawDataUrl = await new Promise((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = (ev) => resolve(String(ev.target.result || ''));
                    reader.onerror = () => reject(new Error('No se pudo leer el archivo seleccionado.'));
                    reader.readAsDataURL(file);
                });

                if (!rawDataUrl.startsWith('data:image/')) {
                    throw new Error('El archivo seleccionado no es una imagen válida.');
                }

                // Verificar que imágenes raster realmente decodifiquen como imagen
                const resolvedMime = mime || (file.name.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/png');
                if (resolvedMime !== 'image/svg+xml') {
                    await new Promise((resolve, reject) => {
                        const probe = new Image();
                        probe.onload = resolve;
                        probe.onerror = () => reject(new Error('El archivo no es una imagen válida o está corrupto.'));
                        probe.src = rawDataUrl;
                    });
                }

                const finalDataUrl = await optimizeRasterDataUrlIfNeeded(rawDataUrl, resolvedMime);

                quoteLogoState = {
                    dataUrl: finalDataUrl,
                    fileName: file.name,
                    fileSize: file.size,
                    mimeType: resolvedMime
                };

                if (logoThumb) logoThumb.src = finalDataUrl;
                if (logoFilename) logoFilename.textContent = file.name;
                if (logoMeta) logoMeta.textContent = `${formatFileSize(file.size)} • Listo para enviar`;
                if (logoDropzone) logoDropzone.classList.add('hidden');
                if (logoPreviewWrap) logoPreviewWrap.classList.remove('hidden');
            } catch (err) {
                clearQuoteLogo();
                showQuoteLogoError(err.message || 'No se pudo procesar la imagen seleccionada.');
            }
        };

        if (logoInput) {
            logoInput.addEventListener('change', (e) => {
                const file = e.target.files && e.target.files[0];
                if (file) handleQuoteLogoFile(file);
            });
        }

        if (logoChangeBtn && logoInput) {
            logoChangeBtn.addEventListener('click', () => {
                logoInput.click();
            });
        }

        if (logoRemoveBtn) {
            logoRemoveBtn.addEventListener('click', () => {
                clearQuoteLogo();
            });
        }

        if (logoDropzone) {
            ['dragenter', 'dragover'].forEach(evtName => {
                logoDropzone.addEventListener(evtName, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    logoDropzone.classList.add('is-dragover');
                });
            });
            ['dragleave', 'drop'].forEach(evtName => {
                logoDropzone.addEventListener(evtName, (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    logoDropzone.classList.remove('is-dragover');
                });
            });
            logoDropzone.addEventListener('drop', (e) => {
                const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
                if (file) handleQuoteLogoFile(file);
            });
        }

        quoteForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const feedback = document.getElementById('quote-feedback');
            feedback.classList.remove('is-error');
            showQuoteLogoError('');

            const payload = {
                name: document.getElementById('quote-name').value.trim(),
                email: document.getElementById('quote-email').value.trim(),
                category: document.getElementById('quote-category').value,
                quantity: Number(document.getElementById('quote-qty').value),
                notes: document.getElementById('quote-notes').value.trim(),
                logoDataUrl: quoteLogoState.dataUrl || null,
                logoName: quoteLogoState.fileName || null
            };

            const originalBtnText = quoteSubmitBtn ? quoteSubmitBtn.textContent : '';
            if (quoteSubmitBtn) {
                quoteSubmitBtn.disabled = true;
                quoteSubmitBtn.textContent = quoteLogoState.dataUrl
                    ? 'Subiendo imagen y enviando...'
                    : 'Enviando solicitud...';
            }

            try {
                const apiUrl = window.ExodoAuth ? window.ExodoAuth.getApiUrl('/api/quotes') : '/api/quotes';
                const res = await fetch(apiUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data.success) {
                    feedback.classList.add('is-error');
                    feedback.textContent = data.error || 'No se pudo registrar la cotización. Intenta nuevamente.';
                    feedback.classList.remove('hidden');
                    return;
                }

                feedback.textContent = quoteLogoState.dataUrl
                    ? `✓ Solicitud registrada con folio ${data.quoteId} (con imagen adjunta). Un asesor revisará tu cotización.`
                    : `✓ Solicitud registrada con folio ${data.quoteId}. Un asesor revisará tu cotización.`;
                feedback.classList.remove('hidden');
                quoteForm.reset();
                clearQuoteLogo();
            } catch (_) {
                feedback.classList.add('is-error');
                feedback.textContent = 'Error de conexión con el servidor al enviar tu cotización. Verifica tu conexión e intenta de nuevo.';
                feedback.classList.remove('hidden');
            } finally {
                if (quoteSubmitBtn) {
                    quoteSubmitBtn.disabled = false;
                    quoteSubmitBtn.textContent = originalBtnText || 'Enviar Solicitud de Cotización →';
                }
            }
        });
    }
}

async function loadAdminCatalogProducts() {
    try {
        const res = await fetch('/api/products');
        if (!res.ok) return;
        const products = await res.json();

        const baseIds = new Set([
            'PRD-01', 'PRD-02', 'PRD-03', 'PRD-04', 'PRD-05', 'PRD-06',
            'PRD-07', 'PRD-08', 'PRD-09', 'PRD-10', 'PRD-11', 'PRD-12', 'PRD-13'
        ]);
        const extraProducts = products.filter(p => !baseIds.has(p.id));
        if (!extraProducts.length) return;

        const grid = document.getElementById('catalog-cards-grid');
        if (!grid) return;

        let count = grid.querySelectorAll('.catalog-item').length;

        const categoryMap = {
            'Bordado en playeras': 'textil',
            'Bordado en gorras': 'textil',
            'Tazas personalizadas': 'drinkware',
            'Vasos personalizados': 'drinkware',
            'Impresión digital': 'imprenta',
            'Tarjetas de presentación': 'imprenta',
            'Lonas publicitarias': 'imprenta',
            'Artículos promocionales': 'promocionales'
        };

        extraProducts.forEach(p => {
            count++;
            const has3D = p.model3d && p.model3d !== 'none';
            const filterSlug = categoryMap[p.category] || 'promocionales';

            const card = document.createElement('div');
            card.className = 'catalog-item';
            card.dataset.category = filterSlug;
            if (has3D) card.dataset.garment = p.model3d;

            card.innerHTML = `
                <span class="cat-num">${String(count).padStart(2, '0')}</span>
                <span class="cat-badge">${p.category}</span>
                <h3>${p.name}</h3>
                <p>${p.description || 'Producto personalizado bajo pedido.'}</p>
                <div class="cat-footer">
                    <strong>$${Number(p.price).toLocaleString()} MXN</strong>
                    <span>${has3D ? 'Configurar en 3D →' : 'Cotizar / Ordenar →'}</span>
                </div>
            `;

            if (has3D) {
                card.addEventListener('pointerenter', () => {
                    prefetchGarmentAssets(p.model3d);
                }, { passive: true });
            }

            card.addEventListener('click', () => {
                if (has3D) {
                    homeState.garmentType = p.model3d;
                    saveHomeStateNow();
                    window.location.href = `../Models/models.html?garment=${encodeURIComponent(p.model3d)}`;
                } else {
                    const quoteSection = document.getElementById('cotizacion');
                    if (quoteSection) quoteSection.scrollIntoView({ behavior: 'smooth' });
                }
            });

            grid.appendChild(card);
        });
    } catch (err) {
        console.warn('No se pudieron cargar los productos nuevos en el inicio:', err);
    }
}

window.addEventListener('DOMContentLoaded', loadAdminCatalogProducts);


// ============================================================================
// RF-17: GALERÍA DE TRABAJOS REALIZADOS (PORTAFOLIO CON FILTROS Y LIGHTBOX)
// ============================================================================
const PORTFOLIO_ITEMS = [
    {
        id: 'work-hoodie-dragon',
        category: 'bordado',
        tag: 'BORDADO 3D • 12,500 PUNTADAS',
        title: 'Hoodie Boxy 450 GSM — Bordado Espalda & Pecho',
        desc: 'Sudadera negra heavyweight con bordado de alta densidad en hilo rayon metálico y contorno satín en relieve.',
        image: '../assets/gallery/hoodie-bordado-1.jpg',
        gradient: 'linear-gradient(135deg, #161618, #302a24)',
        emblem: '✦ HOODIE 450 GSM',
        specs: ['Técnica: Bordado 3D Tatami + Satín', 'Prenda: Hoodie Boxy Felpa Francesa', 'Densidad: 12,500 puntadas', 'Acabado: Hilo dorado y marfil'],
        garment3d: 'hoodie',
        quoteCategory: 'Bordado en playeras / camisas'
    },
    {
        id: 'work-hoodie-minimal',
        category: 'bordado',
        tag: 'BORDADO TONO SOBRE TONO',
        title: 'Hoodie Editorial — Monograma Minimalista',
        desc: 'Bordado discreto tono sobre tono en pecho izquierdo con refuerzo interno termoadhesivo para máximo confort.',
        image: '../assets/gallery/hoodie-bordado-2.jpg',
        gradient: 'linear-gradient(135deg, #272b28, #141715)',
        emblem: '✦ MONOGRAMA EDITORIAL',
        specs: ['Técnica: Bordado plano alta precisión', 'Prenda: Hoodie Verde Olivo 450 GSM', 'Densidad: 5,800 puntadas', 'Uso: Marca de ropa independiente'],
        garment3d: 'hoodie',
        quoteCategory: 'Bordado en playeras / camisas'
    },
    {
        id: 'work-oxford-corp',
        category: 'bordado',
        tag: 'BORDADO CORPORATIVO • 8,400 PUNTADAS',
        title: 'Uniformes Ejecutivos Camisa Oxford',
        desc: 'Escudo corporativo bordado en hilo satinado sobre camisa 100% algodón egipcio para despacho arquitectónico.',
        image: '../assets/gallery/camisa-oxford.jpg',
        gradient: 'linear-gradient(135deg, #1b2230, #0f131c)',
        emblem: '✦ ESCUDO CORPORATIVO',
        specs: ['Técnica: Bordado en hilo rayon', 'Prenda: Camisa Manga Larga Oxford', 'Densidad: 8,400 puntadas', 'Pedido: Lote de 45 uniformes'],
        garment3d: 'long-shirt',
        quoteCategory: 'Bordado en playeras / camisas'
    },
    {
        id: 'work-tshirt-dtf',
        category: 'bordado',
        tag: 'ESTAMPADO DTF HD • 300 DPI',
        title: 'Playera Crewneck Streetwear 280 GSM',
        desc: 'Ilustración a todo color con degradados nítidos y tinta elástica que resiste más de 60 ciclos de lavado.',
        image: '../assets/gallery/playera-dtf.jpg',
        gradient: 'linear-gradient(135deg, #2b1e2c, #161018)',
        emblem: '◈ STREETWEAR DTF HD',
        specs: ['Técnica: Transferencia DTF HD 300 DPI', 'Prenda: Playera Heavyweight 280 GSM', 'Tacto: Ligero y respirable', 'Edición: Colección limitada'],
        garment3d: 'tshirt',
        quoteCategory: 'Bordado en playeras / camisas'
    },
    {
        id: 'work-cap-puff',
        category: 'gorras',
        tag: 'HEADWEAR • RELIEVE PUFF 3D',
        title: 'Gorra Estructurada 6 Paneles',
        desc: 'Bordado frontal en alto relieve con espuma 3D sobre sarga de algodón cepillado y detalle lateral.',
        image: '../assets/gallery/gorra-3d.jpg',
        gradient: 'linear-gradient(135deg, #4b1d24, #261013)',
        emblem: '◈ GORRA PUFF 3D',
        specs: ['Técnica: Bordado 3D Puff (2.5 mm)', 'Prenda: Gorra 6 paneles sarga', 'Densidad: 7,200 puntadas', 'Cierre: Hebilla metálica ajustable'],
        garment3d: 'cap',
        quoteCategory: 'Bordado en gorras'
    },
    {
        id: 'work-beanie-shield',
        category: 'gorras',
        tag: 'HEADWEAR • TEJIDO ACANALADO',
        title: 'Gorro Beanie Fisherman con Escudo',
        desc: 'Parche bordado directo sobre doblez frontal grueso con estabilizador especial para tejido de punto.',
        image: '../assets/gallery/beanie-bordado.jpg',
        gradient: 'linear-gradient(135deg, #332a22, #1a1510)',
        emblem: '✦ BEANIE FISHERMAN',
        specs: ['Técnica: Bordado directo con entretela', 'Prenda: Beanie punto acanalado', 'Densidad: 6,100 puntadas', 'Acabado: Borde satín cerrado'],
        garment3d: 'beanie',
        quoteCategory: 'Bordado en gorras'
    },
    {
        id: 'work-drinkware-set',
        category: 'tazas',
        tag: 'SUBLIMACIÓN HD & GRABADO LÁSER',
        title: 'Tazas Cerámica 11oz y Termos 20oz',
        desc: 'Línea corporativa de termos de acero inoxidable grabados con láser de fibra y tazas sublimadas full-color.',
        image: '../assets/gallery/tazas-termos.jpg',
        gradient: 'linear-gradient(135deg, #21302c, #111917)',
        emblem: '▣ DRINKWARE PREMIUM',
        specs: ['Técnica: Sublimación HD y Láser', 'Material: Cerámica AA / Acero 304', 'Durabilidad: Resistente a microondas y lavado', 'Pedido: Kit bienvenida empresarial'],
        garment3d: null,
        quoteCategory: 'Tazas y vasos personalizados'
    },
    {
        id: 'work-print-kit',
        category: 'imprenta',
        tag: 'IMPRENTA GRAN FORMATO & PAPELERÍA',
        title: 'Lonas Publicitarias y Tarjetas Mate',
        desc: 'Lonas frontlit 13oz con ojillos metálicos y tarjetas de presentación en couché 350g con laminado mate.',
        image: '../assets/gallery/imprenta-lonas.jpg',
        gradient: 'linear-gradient(135deg, #3c3226, #1d1812)',
        emblem: '▣ IMPRENTA & LONAS',
        specs: ['Técnica: Impresión UV / Offset digital', 'Material: Lona 13oz + Couché 350g', 'Acabado: Laminado mate y bastilla', 'Entrega: Producción express 48h'],
        garment3d: null,
        quoteCategory: 'Tarjetas y lonas publicitarias'
    }
];

function initPortfolioGallery() {
    const grid = document.getElementById('portfolio-gallery-grid');
    const filterBar = document.getElementById('gallery-filters');
    const lightbox = document.getElementById('gallery-lightbox');
    if (!grid) return;

    const renderGallery = (filter = 'all') => {
        const items = filter === 'all'
            ? PORTFOLIO_ITEMS
            : PORTFOLIO_ITEMS.filter(item => item.category === filter);

        grid.innerHTML = items.map(item => `
            <article class="gallery-card" data-work-id="${item.id}">
                <div class="gallery-media-wrap">
                    <img src="${item.image}" alt="${item.title}" loading="lazy"
                         onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');">
                    <div class="gallery-fallback-visual hidden" style="background: ${item.gradient};">
                        <span class="gallery-fallback-emblem">${item.emblem}</span>
                        <span class="gallery-fallback-sub">Éxodo Taller</span>
                    </div>
                    <span class="gallery-badge-overlay">${item.tag}</span>
                </div>
                <div class="gallery-info">
                    <h3>${item.title}</h3>
                    <p>${item.desc}</p>
                    <div class="gallery-card-footer">
                        <span>Ver ficha técnica</span>
                        <strong>Ver detalle →</strong>
                    </div>
                </div>
            </article>
        `).join('');

        grid.querySelectorAll('.gallery-card').forEach(card => {
            card.addEventListener('click', () => {
                const work = PORTFOLIO_ITEMS.find(w => w.id === card.dataset.workId);
                if (work) openGalleryLightbox(work);
            });
        });
    };

    const openGalleryLightbox = (work) => {
        if (!lightbox) return;
        const imgEl = document.getElementById('lightbox-img');
        const fallbackEl = document.getElementById('lightbox-fallback');
        const tagEl = document.getElementById('lightbox-tag');
        const titleEl = document.getElementById('lightbox-title');
        const descEl = document.getElementById('lightbox-desc');
        const specsEl = document.getElementById('lightbox-specs');
        const ctaEl = document.getElementById('lightbox-cta');

        imgEl.style.display = 'block';
        fallbackEl.classList.add('hidden');
        fallbackEl.style.background = work.gradient;
        fallbackEl.innerHTML = `<span class="gallery-fallback-emblem">${work.emblem}</span><span class="gallery-fallback-sub">${work.tag}</span>`;
        imgEl.onerror = () => {
            imgEl.style.display = 'none';
            fallbackEl.classList.remove('hidden');
        };
        imgEl.src = work.image;
        imgEl.alt = work.title;

        tagEl.textContent = work.tag;
        titleEl.textContent = work.title;
        descEl.textContent = work.desc;
        specsEl.innerHTML = work.specs.map(s => `<li>✦ ${s}</li>`).join('');

        if (work.garment3d) {
            ctaEl.textContent = 'Personalizar prenda similar en 3D →';
            ctaEl.href = `../Models/models.html?garment=${encodeURIComponent(work.garment3d)}`;
            ctaEl.onclick = null;
        } else {
            ctaEl.textContent = 'Solicitar cotización similar →';
            ctaEl.href = '#cotizacion';
            ctaEl.onclick = (e) => {
                e.preventDefault();
                closeGalleryLightbox();
                const catSelect = document.getElementById('quote-category');
                if (catSelect) catSelect.value = work.quoteCategory;
                document.getElementById('cotizacion')?.scrollIntoView({ behavior: 'smooth' });
            };
        }

        lightbox.classList.remove('hidden');
        lightbox.setAttribute('aria-hidden', 'false');
    };

    const closeGalleryLightbox = () => {
        if (!lightbox) return;
        lightbox.classList.add('hidden');
        lightbox.setAttribute('aria-hidden', 'true');
    };

    if (filterBar) {
        filterBar.querySelectorAll('[data-gallery-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                filterBar.querySelectorAll('[data-gallery-filter]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                renderGallery(btn.dataset.galleryFilter);
            });
        });
    }

    if (lightbox) {
        lightbox.querySelectorAll('[data-close-lightbox]').forEach(el => {
            el.addEventListener('click', closeGalleryLightbox);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !lightbox.classList.contains('hidden')) {
                closeGalleryLightbox();
            }
        });
    }

    renderGallery('all');
}

window.addEventListener('DOMContentLoaded', initPortfolioGallery);