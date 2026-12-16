import { ToolName, ToolPermission } from '../types.js';
import { ConfirmationRequiredError } from '../errors.js';

/**
 * Initialize a Novac transaction directly via the Novac REST API (POST /api/v1/paymentlink/initiate).
 * Falls back to mock checkout URL if NOVAC_MOCK_MODE=true or NOVAC_SECRET_KEY is not configured.
 */
async function initializeNovacTransaction({ email, amountNaira, reference, callbackUrl, customerName, metadata }) {
  const cleanEnv = (v) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
  const publicKey = cleanEnv(process.env.NOVAC_PUBLIC_KEY);
  const secretKey = cleanEnv(process.env.NOVAC_SECRET_KEY);
  const paymentLinkReference = cleanEnv(process.env.NOVAC_PAYMENT_LINK_REFERENCE);
  const isMock =
    process.env.NOVAC_MOCK_MODE === 'true' ||
    (!secretKey && !publicKey) ||
    secretKey === 'your_novac_secret_key' ||
    secretKey.startsWith('mock_');

  if (isMock) {
    throw new Error('Novac checkout is unavailable because mock mode is enabled. No payment link was created.');
  }

  const useDirectInitiate = Boolean(publicKey);
  if (!useDirectInitiate && !paymentLinkReference) {
    throw new Error('NOVAC_PUBLIC_KEY or NOVAC_PAYMENT_LINK_REFERENCE is not configured.');
  }

  // Tolerate NOVAC_BASE_URL set with a trailing /api/v1 (would double the path).
  const baseUrl = cleanEnv(process.env.NOVAC_BASE_URL || 'https://api.novacpayment.com')
    .replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
  const nameParts = (customerName || 'Voxy Customer').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Voxy';
  const lastName = nameParts.slice(1).join(' ') || 'Customer';
  const endpoint = useDirectInitiate ? '/api/v1/initiate' : '/api/v1/paymentlink/initiate';
  const authKey = useDirectInitiate ? publicKey : secretKey;
  const payload = {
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
  };

  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let response;
    let responseBody = '';
    try {
      response = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      responseBody = await response.text();
      let data = {};
      try { data = responseBody ? JSON.parse(responseBody) : {}; } catch {}
      if (!response.ok || data?.status === false) {
        const safeBody = responseBody.slice(0, 1500);
        console.error('[PaymentTool] Novac initiate failed', {
          attempt, status: response.status, endpoint, body: safeBody,
          config: { hasPublicKey: Boolean(publicKey), hasSecretKey: Boolean(secretKey),
            hasPaymentLinkReference: Boolean(paymentLinkReference),
            keyMode: /test/i.test(authKey) ? 'test' : 'live-or-unknown', baseUrl },
        });
        const err = new Error(data?.message || `Novac API error (HTTP ${response.status})`);
        err.status = response.status;
        throw err;
      }

      const resData = data?.data || data;
      const redirectUrl = resData?.paymentRedirectUrl || resData?.redirectUrl || resData?.checkoutUrl;
      if (!redirectUrl) {
        console.error('[PaymentTool] Novac response missing checkout URL', {
          attempt, status: response.status, body: responseBody.slice(0, 1500),
        });
        throw new Error('Novac did not return a paymentRedirectUrl');
      }

      let parsedUrl;
      try { parsedUrl = new URL(redirectUrl); } catch {
        throw new Error('Novac returned an invalid checkout URL.');
      }
      if (parsedUrl.protocol !== 'https:' || !(parsedUrl.hostname === 'novacpayment.com' || parsedUrl.hostname.endsWith('.novacpayment.com'))) {
        console.error('[PaymentTool] Rejected Novac checkout URL with unexpected host', {
          attempt, host: parsedUrl.hostname,
        });
        throw new Error('Novac returned an untrusted checkout URL. No payment link was issued.');
      }

      return {
        authorizationUrl: parsedUrl.toString(),
        paymentRedirectUrl: parsedUrl.toString(),
        reference: resData?.transactionReference || resData?.reference || reference,
      };
    } catch (err) {
      lastError = err;
      // Never retry a 4xx with the same transactionReference: Novac rejects
      // duplicate references, so a retry only masks the real error.
      if (attempt === 2 || (err?.status >= 400 && err?.status < 500)) break;
      console.warn('[PaymentTool] Retrying Novac initiation once after failure:', err?.message);
    }
  }

  throw new Error(`Payment link couldn't be created. Please try again. (${lastError?.message || 'Novac unavailable'})`);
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
    'Initializes a Novac hosted checkout and returns a server-generated checkout URL. The customer-facing UI must use only this tool result. Never invent or declare a payment link or declare an order paid.',
  permission: ToolPermission.REQUEST_PAYMENT,
  parameters: [
    { name: 'orderId',       type: 'string', required: false, description: 'Draft order ID if already created.' },
    { name: 'amount',        type: 'number', required: true,  description: 'Total amount in Naira (₦) — e.g. 4500 for ₦4,500.' },
    { name: 'customerEmail', type: 'string', required: true, description: 'Real customer email, collected before payment.' },
    { name: 'deliveryAddress', type: 'string', required: true, description: 'Delivery address, collected before payment.' },
    { name: 'items',         type: 'array',  required: false, description: 'Confirmed items: [{ productId, name, quantity, unitPrice }]' },
  ],

  async execute(args = {}, context = {}) {
    // GUARDRAIL: customer must have confirmed (PRD §4.2)
    if (context?.confirmation?.confirmed !== true) {
      throw new ConfirmationRequiredError(
        context?.confirmation?.summary ??
          `Payment of ₦${args?.amount ?? '?'} must be explicitly confirmed by the customer first.`,
      );
    }

    const businessId = context?.businessId;
    const customerEmail = args?.customerEmail || context?.customerEmail;
    const amountNaira = Number(args?.amount);

    if (!businessId) {
      throw new Error('Cannot request payment without a verified business context.');
    }
    if (!customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail) || /@(voxy\.app)$/i.test(customerEmail)) {
      throw new Error('Customer email is required before payment. Ask for a real email address first.');
    }
    const deliveryAddress = args?.deliveryAddress || context?.deliveryAddress || context?.deliveryLocation;
    if (!deliveryAddress || String(deliveryAddress).trim().length < 3) {
      throw new Error('Delivery address is required before payment. Ask for the delivery address first.');
    }
    if (!Number.isFinite(amountNaira) || amountNaira <= 0) {
      throw new Error('Payment amount must be greater than ₦0.');
    }

    const amountKobo = Math.round(amountNaira * 100);
    const reference = generateReference();

    // Persist the local payment before creating a provider checkout. If this
    // fails, do not send the customer to Novac with an untrackable reference.
    const pMod = await import('@/lib/prisma');
    const prisma = pMod.prisma;
    if (!prisma?.payment?.create) {
      throw new Error('Payment storage is unavailable. No checkout was created.');
    }

    const business = await prisma.business.findUnique({ where: { id: businessId } });
    if (!business) {
      throw new Error('The business associated with this conversation could not be found.');
    }

    let customerId = context?.customerId || null;
    if (customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, businessId },
      });
      if (!customer) customerId = null;
    }

    if (!customerId) {
      const existingCustomer = await prisma.customer.findFirst({
        where: { businessId, email: customerEmail },
      });
      if (existingCustomer) {
        customerId = existingCustomer.id;
      } else {
        const createdCustomer = await prisma.customer.create({
          data: {
            businessId,
            name: context?.customerName || 'Customer',
            email: customerEmail,
            channel: 'web_chat',
          },
        });
        customerId = createdCustomer.id;
      }
    }

    let orderId = args?.orderId || null;
    if (orderId) {
      const order = await prisma.order.findUnique({ where: { id: orderId } });
      if (!order || order.businessId !== businessId || order.customerId !== customerId) {
        throw new Error('The selected order could not be verified for this customer and business.');
      }
      if (['paid', 'cancelled'].includes(String(order.status).toLowerCase())) {
        throw new Error('This order is no longer payable.');
      }
    } else {
      const latestOrder = await prisma.order.findFirst({
        where: {
          businessId,
          customerId,
          status: { in: ['draft', 'pending', 'confirmed'] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (latestOrder) orderId = latestOrder.id;
    }

    if (!orderId) {
      const rawItems = args?.items?.length ? args.items : (context?.draftOrder?.lines || []);
      const itemsToCreate = rawItems.map((item) => ({
        productId: item.productId || null,
        quantity: Math.max(1, Number(item.quantity) || 1),
        unitPriceKobo: Math.round((Number(item.unitPrice ?? item.price) || 0) * 100),
      })).filter((item) => item.productId);

      const newOrder = await prisma.order.create({
        data: {
          businessId,
          customerId,
          status: 'draft',
          totalKobo: amountKobo,
          currency: 'NGN',
          idempotencyKey: reference,
          ...(itemsToCreate.length > 0 ? { items: { create: itemsToCreate } } : {}),
        },
      });
      orderId = newOrder.id;
    }

    await prisma.payment.create({
      data: {
        businessId,
        purpose: 'ORDER',
        ownerId: businessId,
        orderId,
        customerId,
        provider: 'novac',
        reference,
        amountKobo,
        currency: 'NGN',
        status: 'PENDING',
        metadata: { customerEmail, deliveryAddress },
      },
    });

    // ── Step 2: Call Novac only after the local payment record exists ────────
    const bizSlug = business.slug || '';
    const configuredAppUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
    const isLocalhostUrl = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(configuredAppUrl);
    const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
    const appUrl =
      configuredAppUrl && !(process.env.VERCEL === '1' && isLocalhostUrl)
        ? configuredAppUrl
        : vercelHost
          ? `https://${vercelHost.replace(/\/$/, '')}`
          : configuredAppUrl || 'http://localhost:3000';
    const callbackUrl = `${appUrl}/api/v1/payments/callback?slug=${encodeURIComponent(bizSlug)}&reference=${encodeURIComponent(reference)}`;

    const novacResult = await initializeNovacTransaction({
      email: customerEmail,
      amountNaira,
      reference,
      callbackUrl,
      customerName: context?.customerName || 'Customer',
      metadata: { orderId, businessId, customerEmail, deliveryAddress },
    });

    if (prisma?.payment?.update && novacResult.reference && novacResult.reference !== reference) {
      await prisma.payment.update({
        where: { reference },
        data: { providerReference: novacResult.reference },
      }).catch((err) => {
        console.error('[PaymentTool] Could not save Novac provider reference:', err?.message);
      });
    }

    const checkoutUrl = novacResult.paymentRedirectUrl;
    console.log('[PaymentTool] Novac checkout initialized', { reference: novacResult.reference, host: new URL(checkoutUrl).hostname });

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
