import { ToolName, ToolPermission } from '../types.js';
import { ConfirmationRequiredError } from '../errors.js';

/**
 * Initialize a Novac transaction directly via the Novac REST API (POST /api/v1/paymentlink/initiate).
 * Falls back to mock checkout URL if NOVAC_MOCK_MODE=true or NOVAC_SECRET_KEY is not configured.
 */
async function initializeNovacTransaction({ email, amountNaira, reference, callbackUrl, customerName, metadata }) {
  const publicKey = process.env.NOVAC_PUBLIC_KEY || '';
  const secretKey = process.env.NOVAC_SECRET_KEY || '';
  const paymentLinkReference = process.env.NOVAC_PAYMENT_LINK_REFERENCE || '';
  const isMock =
    process.env.NOVAC_MOCK_MODE === 'true' ||
    (!secretKey && !publicKey) ||
    secretKey === 'your_novac_secret_key' ||
    secretKey.startsWith('mock_');

  if (isMock) {
    const mockUrl = `https://www.app.novacpayment.com/pay/mock?reference=${encodeURIComponent(reference)}&amount=${amountNaira}`;
    return {
      authorizationUrl: mockUrl,
      paymentRedirectUrl: mockUrl,
      reference,
    };
  }

  const useDirectInitiate = Boolean(publicKey);
  if (!useDirectInitiate && !paymentLinkReference) {
    throw new Error('NOVAC_PUBLIC_KEY or NOVAC_PAYMENT_LINK_REFERENCE is not configured.');
  }

  const baseUrl = (process.env.NOVAC_BASE_URL || 'https://api.novacpayment.com').replace(/\/$/, '');
  const nameParts = (customerName || 'Voxy Customer').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Voxy';
  const lastName = nameParts.slice(1).join(' ') || 'Customer';

  const endpoint = useDirectInitiate ? '/api/v1/initiate' : '/api/v1/paymentlink/initiate';
  const authKey = useDirectInitiate ? publicKey : secretKey;

  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authKey}`,
    },
    body: JSON.stringify({
      ...(useDirectInitiate ? { transactionReference: reference } : { paymentLinkReference, reference }),
      amount: amountNaira,
      currency: 'NGN',
      redirectUrl: callbackUrl,
      metaData: JSON.stringify({ ...(metadata || {}), voxyReference: reference }),
      checkoutCustomerData: {
        email: email || 'customer@voxy.app',
        firstName,
        lastName,
        phoneNumber: metadata?.phoneNumber || '08000000000',
      },
      checkoutCustomizationData: {
        paymentDescription: `Voxy order payment (${reference})`,
      },
    }),
    signal: AbortSignal.timeout(20000),
  });

  const data = await res.json().catch(() => ({}));

  if (!res.ok || data?.status === false) {
    throw new Error(data?.message || `Novac API error (HTTP ${res.status})`);
  }

  const resData = data?.data || data;
  const redirectUrl = resData?.paymentRedirectUrl || resData?.redirectUrl || resData?.checkoutUrl;
  if (!redirectUrl) {
    throw new Error(data?.message || 'Novac did not return a paymentRedirectUrl');
  }

  return {
    authorizationUrl: redirectUrl,
    paymentRedirectUrl: redirectUrl,
    reference: resData?.transactionReference || resData?.reference || reference,
  };
}

/** Generate a unique payment reference */
function generateReference() {
  const ts    = Date.now().toString(36);
  const rand  = Math.random().toString(36).slice(2, 9);
  return `NVC_ORDER_${ts}_${rand}`.toUpperCase();
}

/** @type {import('../types.js').ToolDefinition} */
export const paymentTool = {
  name: ToolName.PAYMENT_REQUEST,
  description:
    'Request payment for an order the customer has explicitly confirmed. ' +
    'Initializes a Novac hosted checkout and returns the paymentRedirectUrl (authorizationUrl) to present to the customer. Never declare an order paid.',
  permission: ToolPermission.REQUEST_PAYMENT,
  parameters: [
    { name: 'orderId',       type: 'string', required: false, description: 'Draft order ID if already created.' },
    { name: 'amount',        type: 'number', required: true,  description: 'Total amount in Naira (₦) — e.g. 4500 for ₦4,500.' },
    { name: 'customerEmail', type: 'string', required: false, description: 'Customer email for Novac receipt.' },
    { name: 'items',         type: 'array',  required: false, description: 'Confirmed items: [{ productId, name, quantity, unitPrice }]' },
  ],

  async execute(args = {}, context = {}) {
    // GUARDRAIL: customer must have confirmed (PRD §4.2)
    if (context?.confirmation?.confirmed === false) {
      throw new ConfirmationRequiredError(
        context?.confirmation?.summary ??
          `Payment of ₦${args?.amount ?? '?'} must be explicitly confirmed by the customer first.`,
      );
    }

    const businessId    = context?.businessId || 'biz_test';
    const customerEmail = args?.customerEmail || context?.customerEmail || 'customer@voxy.app';
    const amountNaira   = Number(args?.amount) || 0;

    if (amountNaira <= 0) {
      throw new Error('Payment amount must be greater than ₦0.');
    }

    const amountKobo = Math.round(amountNaira * 100);
    const reference  = generateReference();

    let prisma = null;
    try {
      const pMod = await import('@/lib/prisma');
      prisma = pMod.prisma;
    } catch { /* no prisma — continue without DB */ }

    let validBusinessId = context?.businessId;
    let orderId = args?.orderId || null;
    let customerId = context?.customerId || null;

    if (prisma) {
      try {
        // Resolve valid businessId
        if (validBusinessId) {
          const biz = await prisma.business.findUnique({ where: { id: validBusinessId } }).catch(() => null);
          if (!biz) {
            const firstBiz = await prisma.business.findFirst().catch(() => null);
            if (firstBiz) validBusinessId = firstBiz.id;
          }
        } else {
          const firstBiz = await prisma.business.findFirst().catch(() => null);
          if (firstBiz) validBusinessId = firstBiz.id;
        }

        if (validBusinessId) {
          // Resolve customerId
          if (customerId) {
            const cust = await prisma.customer.findUnique({ where: { id: customerId } }).catch(() => null);
            if (!cust) customerId = null;
          }

          if (!customerId) {
            const existing = await prisma.customer.findFirst({
              where: { businessId: validBusinessId, email: customerEmail },
            }).catch(() => null);

            if (existing) {
              customerId = existing.id;
            } else {
              const created = await prisma.customer.create({
                data: {
                  businessId: validBusinessId,
                  name: context?.customerName || 'Customer',
                  email: customerEmail,
                  channel: 'web_chat',
                },
              }).catch(() => null);
              if (created) customerId = created.id;
            }
          }

          // Validate provided orderId
          if (orderId) {
            const found = await prisma.order.findUnique({ where: { id: orderId } }).catch(() => null);
            if (!found) orderId = null;
          }

          // Find latest draft order
          if (!orderId && customerId) {
            const latest = await prisma.order.findFirst({
              where: { businessId: validBusinessId, customerId, status: { in: ['draft', 'pending'] } },
              orderBy: { createdAt: 'desc' },
            }).catch(() => null);
            if (latest) orderId = latest.id;
          }

          // Create order if none found
          if (!orderId && customerId) {
            const rawItems = args?.items?.length ? args.items : (context?.draftOrder?.lines || []);
            const itemsToCreate = rawItems.map(it => ({
              productId:     it.productId || null,
              quantity:      it.quantity || 1,
              unitPriceKobo: Math.round((it.unitPrice || it.price || 0) * 100),
            })).filter(it => it.productId);

            const newOrder = await prisma.order.create({
              data: {
                businessId: validBusinessId,
                customerId,
                status:    'draft',
                totalKobo: amountKobo,
                currency:  'NGN',
                idempotencyKey: reference,
                ...(itemsToCreate.length > 0 ? { items: { create: itemsToCreate } } : {}),
              },
            }).catch((err) => {
              console.error('[PaymentTool] Order DB creation error:', err?.message);
              return null;
            });

            if (newOrder) orderId = newOrder.id;
          }

          // Create local Payment record (PENDING)
          if (orderId && prisma.payment?.create) {
            await prisma.payment.create({
              data: {
                businessId: validBusinessId,
                purpose:    'ORDER',
                ownerId:    validBusinessId,
                orderId,
                customerId,
                provider:   'novac',
                reference,
                amountKobo,
                currency:   'NGN',
                status:     'PENDING',
                metadata:   { customerEmail },
              },
            }).catch((err) => {
              console.error('[PaymentTool] Payment DB creation error:', err?.message);
            });
          }
        }
      } catch (dbErr) {
        console.warn('[PaymentTool] DB step warning:', dbErr?.message);
      }
    }

    // ── Step 2: Call Novac API directly ───────────────────────────────────────
    let bizSlug = '';
    if (prisma?.business?.findUnique && businessId) {
      const biz = await prisma.business.findUnique({ where: { id: businessId } }).catch(() => null);
      if (biz?.slug) bizSlug = biz.slug;
    }

    const configuredAppUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
    const isLocalhostUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(configuredAppUrl);
    const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
    const appUrl =
      configuredAppUrl && !(process.env.VERCEL === '1' && isLocalhostUrl)
        ? configuredAppUrl
        : vercelHost
          ? `https://${vercelHost.replace(/\/$/, '')}`
          : configuredAppUrl || 'http://localhost:3000';
    const callbackUrl = bizSlug
      ? `${appUrl}/api/v1/payments/callback?slug=${encodeURIComponent(bizSlug)}&reference=${encodeURIComponent(reference)}`
      : `${appUrl}/api/v1/payments/callback?reference=${encodeURIComponent(reference)}`;

    const novacResult = await initializeNovacTransaction({
      email:        customerEmail,
      amountNaira,
      reference,
      callbackUrl,
      customerName: context?.customerName || 'Customer',
      metadata:     { orderId, businessId, customerEmail },
    });

    if (prisma?.payment?.update && novacResult.reference) {
      await prisma.payment.update({
        where: { reference },
        data: { providerReference: novacResult.reference },
      }).catch(() => {});
    }

    const checkoutUrl = novacResult.paymentRedirectUrl;
    console.log(`✅ [PaymentTool] Novac URL: ${checkoutUrl}`);

    return {
      orderId,
      reference:          novacResult.reference,
      authorizationUrl:   checkoutUrl,
      paymentRedirectUrl: checkoutUrl,
      paymentLink:        checkoutUrl,
      checkoutUrl:        checkoutUrl,
    };
  },
};
