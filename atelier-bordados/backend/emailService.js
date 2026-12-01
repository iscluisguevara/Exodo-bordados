/**
 * EXODO BORDADOS — Servicio de Notificaciones Automáticas por Correo (RF-16)
 * Usa Nodemailer con Gmail SMTP (SMTP_USER y SMTP_PASS en variables de entorno).
 * Si las credenciales no están configuradas, registra un console.warn y nunca bloquea ni rompe el pedido.
 */

let nodemailer = null;
try {
    nodemailer = require('nodemailer');
} catch (_) {
    console.warn('[EXODO Mailer] El paquete "nodemailer" no está instalado.');
}

const EMAIL_PRODUCTION_STAGES = [
    'Cotización',
    'Diseño aprobado',
    'En producción',
    'En bordado o impresión',
    'Empaque',
    'Enviado',
    'Entregado'
];

let cachedTransporter = null;
let missingConfigWarned = false;

function getSmtpConfig() {
    const user = String(process.env.SMTP_USER || '').trim();
    const pass = String(process.env.SMTP_PASS || '').trim();
    const host = String(process.env.SMTP_HOST || '').trim();
    const port = Number(process.env.SMTP_PORT) || 465;
    return { user, pass, host, port };
}

function getTransporter() {
    if (!nodemailer) return null;
    const { user, pass, host, port } = getSmtpConfig();

    if (!user || !pass) {
        if (!missingConfigWarned) {
            missingConfigWarned = true;
            console.warn(
                '[EXODO Mailer] Variables SMTP_USER y/o SMTP_PASS no configuradas. Los correos automáticos (RF-16) se omitirán sin interrumpir el flujo.'
            );
        }
        return null;
    }

    if (!cachedTransporter) {
        cachedTransporter = host
            ? nodemailer.createTransport({
                  host,
                  port,
                  secure: port === 465,
                  auth: { user, pass },
                  connectionTimeout: 8000,
                  greetingTimeout: 8000,
                  socketTimeout: 10000
              })
            : nodemailer.createTransport({
                  service: 'gmail',
                  auth: { user, pass },
                  connectionTimeout: 8000,
                  greetingTimeout: 8000,
                  socketTimeout: 10000
              });
    }

    return cachedTransporter;
}

function escapeEmailHtml(val) {
    return String(val ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatMxn(amount) {
    const num = Number(amount) || 0;
    return `$${num.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} MXN`;
}

function buildStageProgressHtml(activeStage) {
    const idx = Math.max(
        0,
        EMAIL_PRODUCTION_STAGES.findIndex(
            s => s.toLowerCase() === String(activeStage || '').trim().toLowerCase()
        )
    );

    const rows = EMAIL_PRODUCTION_STAGES.map((stage, i) => {
        const isDone = i < idx;
        const isCurrent = i === idx;
        const dotColor = isCurrent ? '#8C6D46' : (isDone ? '#161616' : '#D9D4CB');
        const textColor = isCurrent ? '#161616' : (isDone ? '#33312E' : '#8A857E');
        const fontWeight = isCurrent ? '700' : (isDone ? '600' : '400');
        const badge = isCurrent
            ? '<span style="display:inline-block;margin-left:8px;padding:2px 7px;background:#8C6D46;color:#FFFFFF;font-size:10px;letter-spacing:0.8px;text-transform:uppercase;">Etapa actual</span>'
            : (isDone ? '<span style="margin-left:6px;color:#276749;font-size:11px;">✓</span>' : '');

        return `
            <tr>
                <td style="padding:5px 0;vertical-align:middle;">
                    <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${dotColor};margin-right:10px;vertical-align:middle;"></span>
                    <span style="font-size:13px;color:${textColor};font-weight:${fontWeight};">${i + 1}. ${escapeEmailHtml(stage)}</span>
                    ${badge}
                </td>
            </tr>
        `;
    }).join('');

    return `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0;padding:14px 16px;background:#F6F4EF;border:1px solid #E3DDD3;">
            <tr>
                <td style="padding-bottom:8px;font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:#8C6D46;font-weight:700;">
                    Seguimiento de Producción (7 Etapas)
                </td>
            </tr>
            ${rows}
        </table>
    `;
}

function buildItemsSummaryHtml(order) {
    const items = Array.isArray(order?.items) && order.items.length > 0
        ? order.items
        : (order?.order ? [order.order] : []);

    if (items.length === 0) return '';

    const rows = items.map(it => {
        const qty = Number(it.quantity) || 1;
        const lineTotal = Number(it.lineTotal ?? ((Number(it.unitPrice ?? it.price) || 0) * qty));
        return `
            <tr>
                <td style="padding:8px 0;border-bottom:1px solid #EAE5DC;font-size:13px;color:#161616;">
                    <strong>${escapeEmailHtml(it.garmentName || 'Prenda personalizada')}</strong><br>
                    <span style="font-size:12px;color:#66635E;">${escapeEmailHtml(it.techniqueName || 'Bordado / Estampado')} • Cant: ${qty}</span>
                </td>
                <td align="right" style="padding:8px 0;border-bottom:1px solid #EAE5DC;font-size:13px;color:#161616;font-weight:600;white-space:nowrap;">
                    ${formatMxn(lineTotal)}
                </td>
            </tr>
        `;
    }).join('');

    const total = Number(order?.total ?? order?.pricing?.total ?? 0);

    return `
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;border-collapse:collapse;">
            ${rows}
            <tr>
                <td style="padding:12px 0 4px;font-size:13px;font-weight:700;color:#161616;text-transform:uppercase;letter-spacing:0.8px;">
                    Total del pedido
                </td>
                <td align="right" style="padding:12px 0 4px;font-size:16px;font-weight:700;color:#8C6D46;">
                    ${formatMxn(total)}
                </td>
            </tr>
        </table>
    `;
}

function buildExodoEmailTemplate({ eyebrow, title, greeting, bodyParagraph, order, currentStage }) {
    const folio = escapeEmailHtml(order?.folio || order?.orderId || 'N/A');
    const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    const trackLink = appUrl ? `${appUrl}/home/index.html#rastreo` : '';

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${escapeEmailHtml(title)}</title>
</head>
<body style="margin:0;padding:24px 12px;background:#EFECE6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#161616;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#FFFFFF;border:1px solid #DFD9CE;">
        <tr>
            <td style="background:#161616;padding:24px 28px;color:#F6F4EF;">
                <div style="font-family:Georgia,'Times New Roman',serif;font-size:24px;letter-spacing:4px;font-weight:700;">EXODO</div>
                <div style="font-size:10px;letter-spacing:2.4px;text-transform:uppercase;color:#C8A46E;margin-top:4px;">Bordados &amp; Personalización Textil</div>
            </td>
        </tr>
        <tr>
            <td style="padding:28px;">
                <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8C6D46;font-weight:700;margin-bottom:8px;">
                    ${escapeEmailHtml(eyebrow)}
                </div>
                <h1 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-size:26px;font-weight:600;line-height:1.2;color:#161616;">
                    ${escapeEmailHtml(title)}
                </h1>
                <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#33312E;">
                    ${escapeEmailHtml(greeting)}
                </p>
                <p style="margin:0 0 16px;font-size:14px;line-height:1.65;color:#4D4A45;">
                    ${escapeEmailHtml(bodyParagraph)}
                </p>
                <div style="padding:12px 16px;background:#FAF8F5;border-left:3px solid #8C6D46;margin-bottom:14px;">
                    <span style="font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#66635E;display:block;">Folio de Orden</span>
                    <strong style="font-size:18px;letter-spacing:1px;color:#161616;">${folio}</strong>
                </div>
                ${buildStageProgressHtml(currentStage || order?.status || order?.production_stage || 'Cotización')}
                ${buildItemsSummaryHtml(order)}
                ${trackLink ? `
                <div style="margin-top:24px;text-align:center;">
                    <a href="${escapeEmailHtml(trackLink)}" style="display:inline-block;padding:12px 24px;background:#161616;color:#F6F4EF;text-decoration:none;font-size:12px;letter-spacing:1.4px;text-transform:uppercase;font-weight:600;">
                        Consultar seguimiento en línea
                    </a>
                </div>
                ` : ''}
            </td>
        </tr>
        <tr>
            <td style="padding:18px 28px;background:#FAF8F5;border-top:1px solid #EAE5DC;font-size:11px;color:#66635E;line-height:1.6;">
                <strong>EXODO Bordados</strong> • Laguna Madre #105 B, H. Matamoros, Tamps., C.P. 87350<br>
                WhatsApp: 868 796 0723 • Correo automático de seguimiento de taller.
            </td>
        </tr>
    </table>
</body>
</html>`;
}

function resolveEventEmailContent(eventType, order, explicitStage) {
    const folio = order?.folio || order?.orderId || 'SIN-FOLIO';
    const customerName = order?.customer_name || order?.user?.name || 'Cliente';
    const stage = explicitStage || order?.status || order?.production_stage || 'Cotización';

    switch (eventType) {
        case 'order_created':
            return {
                subject: `Confirmación de Pedido ${folio} — EXODO Bordados`,
                eyebrow: 'CONFIRMACIÓN DE PEDIDO',
                title: 'Recibimos tu solicitud de taller',
                greeting: `Hola ${customerName},`,
                bodyParagraph: `Tu pedido ${folio} ha sido registrado correctamente en EXODO Bordados. A continuación puedes consultar el resumen y el avance inicial de tu orden.`,
                currentStage: stage
            };
        case 'payment_confirmed':
            return {
                subject: `Pago Confirmado — Pedido ${folio} — EXODO Bordados`,
                eyebrow: 'CONFIRMACIÓN DE PAGO',
                title: 'Tu pago ha sido aprobado',
                greeting: `Hola ${customerName},`,
                bodyParagraph: `Confirmamos la acreditación del pago de tu pedido ${folio}. Nuestro equipo continuará con la validación de tu diseño y preparación en taller.`,
                currentStage: stage
            };
        case 'design_approved':
            return {
                subject: `Diseño Aprobado — Pedido ${folio} — EXODO Bordados`,
                eyebrow: 'APROBACIÓN DE DISEÑO',
                title: 'Tu diseño fue aprobado para taller',
                greeting: `Hola ${customerName},`,
                bodyParagraph: `Buenas noticias: nuestro equipo de diseño revisó y aprobó el arte de tu pedido ${folio}. Tu orden pasa lista a programación de producción.`,
                currentStage: 'Diseño aprobado'
            };
        case 'order_delivered':
            return {
                subject: `Pedido Entregado ${folio} — Gracias por confiar en EXODO Bordados`,
                eyebrow: 'ENTREGA FINAL COMPLETADA',
                title: 'Tu pedido ha sido entregado',
                greeting: `Hola ${customerName},`,
                bodyParagraph: `Tu pedido ${folio} ha completado todas las etapas y fue marcado como Entregado. Gracias por confiar en EXODO Bordados; quedamos a tus órdenes para tus próximos proyectos.`,
                currentStage: 'Entregado'
            };
        case 'stage_updated':
        default: {
            const stageNotes = {
                'En producción': `Tu pedido ${folio} ya ingresó formalmente a línea de producción en nuestro taller.`,
                'En bordado o impresión': `Tu pedido ${folio} se encuentra actualmente en proceso de bordado o impresión de alta precisión.`,
                'Empaque': `Tu pedido ${folio} terminó su fabricación y está en control de calidad y empaque.`,
                'Enviado': `Tu pedido ${folio} ya fue despachado / está listo para entrega.`
            };
            return {
                subject: `Actualización de Pedido ${folio}: ${stage} — EXODO Bordados`,
                eyebrow: 'ACTUALIZACIÓN DE PRODUCCIÓN',
                title: `Tu pedido avanzó a: ${stage}`,
                greeting: `Hola ${customerName},`,
                bodyParagraph: stageNotes[stage] || `El estado de tu pedido ${folio} se actualizó a "${stage}".`,
                currentStage: stage
            };
        }
    }
}

function getEmailEventForStage(stage) {
    const clean = String(stage || '').trim();
    if (clean === 'Diseño aprobado') return 'design_approved';
    if (clean === 'Entregado') return 'order_delivered';
    if (['En producción', 'En bordado o impresión', 'Empaque', 'Enviado'].includes(clean)) {
        return 'stage_updated';
    }
    return null;
}

async function sendOrderNotificationEmail(eventType, order, options = {}) {
    const to = String(options.to || order?.customer_email || order?.user?.email || '').trim();
    const sentAt = new Date().toISOString();
    const content = resolveEventEmailContent(eventType, order, options.stage);

    const baseResult = {
        eventType,
        to,
        billingCopyTo: order?.billing?.billingEmail || null,
        subject: content.subject,
        sentAt,
        sent: false,
        simulated: true
    };

    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        console.warn(`[EXODO Mailer] Correo de destino inválido o vacío para evento "${eventType}".`);
        return { ...baseResult, reason: 'invalid_recipient' };
    }

    const transporter = getTransporter();
    if (!transporter) {
        return { ...baseResult, reason: 'smtp_not_configured' };
    }

    const { user } = getSmtpConfig();
    const html = buildExodoEmailTemplate({
        ...content,
        order
    });

    const mailOptions = {
        from: `"EXODO Bordados" <${user}>`,
        to,
        subject: content.subject,
        html,
        text: `${content.greeting}\n\n${content.bodyParagraph}\nFolio: ${order?.folio || order?.orderId || ''}\nEtapa actual: ${content.currentStage}\n\nEXODO Bordados`
    };

    if (order?.billing?.billingEmail && order.billing.billingEmail.toLowerCase() !== to.toLowerCase()) {
        mailOptions.cc = order.billing.billingEmail;
    }

    try {
        const info = await transporter.sendMail(mailOptions);
        console.log(`[EXODO Mailer] Correo enviado (${eventType}) a ${to} | Folio: ${order?.folio || 'N/A'} | MessageId: ${info.messageId || 'OK'}`);
        return {
            ...baseResult,
            sent: true,
            simulated: false,
            messageId: info.messageId || null
        };
    } catch (err) {
        console.error(`[EXODO Mailer Error] Fallo al enviar correo (${eventType}) a ${to}:`, err.message);
        return {
            ...baseResult,
            sent: false,
            simulated: true,
            error: err.message
        };
    }
}

module.exports = {
    EMAIL_PRODUCTION_STAGES,
    getEmailEventForStage,
    sendOrderNotificationEmail,
    buildExodoEmailTemplate
};
