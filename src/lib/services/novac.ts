import crypto from 'crypto';

const DEFAULT_NOVAC_BASE_URL = 'https://api.novacpayment.com';

export type NovacNormalizedStatus =
  | 'pending'
  | 'verification_pending'
  | 'successful'
  | 'failed'
  | 'abandoned'
  | 'reversed';

export interface NovacInitiateParams {
  email: string;
  amountKobo: number;
  currency?: string;
  reference: string;
  callbackUrl?: string;
  paymentLinkReference?: string;
  customerName?: string;
  metadata?: Record<string, any>;
}

export interface NovacInitiateResult {
  transactionReference: string;
  paymentRedirectUrl: string;
  amountNaira: number;
  statusCode?: string;
  raw: any;
}

export interface NovacVerifyResult {
  status: string;
  normalizedStatus: NovacNormalizedStatus;
  reference: string;
  providerReference: string | null;
  amountNaira: number;
  amountKobo: number;
  currency: string;
  channel: string;
  paidAt: string | null;
  customer: {
    email?: string;
    name?: string;
  };
  raw: any;
}

function getNovacConfig() {
  const cleanEnv = (v?: string) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();
  const secretKey = cleanEnv(process.env.NOVAC_SECRET_KEY);
  const publicKey = cleanEnv(process.env.NOVAC_PUBLIC_KEY);
  const baseUrl = cleanEnv(process.env.NOVAC_BASE_URL || DEFAULT_NOVAC_BASE_URL)
    .replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
  const paymentLinkReference = cleanEnv(process.env.NOVAC_PAYMENT_LINK_REFERENCE);
  const allowedWebhookIp = process.env.NOVAC_WEBHOOK_ALLOWED_IP || '';
  const webhookSecret = process.env.NOVAC_WEBHOOK_SECRET || '';

  return {
    secretKey,
    publicKey,
    baseUrl,
    paymentLinkReference,
    allowedWebhookIp,
    webhookSecret,
  };
}

export function isNovacMockMode(): boolean {
  const { secretKey } = getNovacConfig();
  return (
    process.env.NOVAC_MOCK_MODE === 'true' ||
    !secretKey ||
    secretKey === 'your_novac_secret_key' ||
    secretKey.startsWith('mock_')
  );
}

/**
 * Normalizes Novac transaction status strings into Voxy's canonical 6-state model.
 */
export function normalizeNovacStatus(rawStatus: unknown): NovacNormalizedStatus {
  const s = String(rawStatus || '').trim().toLowerCase();

  if (s === 'successful' || s === 'success' || s === 'completed' || s === 'paid') {
    return 'successful';
  }
  if (s === 'verification_pending' || s === 'verifying') {
    return 'verification_pending';
  }
  if (s === 'abandoned' || s === 'cancelled' || s === 'canceled' || s === 'expired') {
    return 'abandoned';
  }
  if (s === 'reversed' || s === 'refunded' || s === 'chargeback') {
    return 'reversed';
  }
  if (s === 'failed' || s === 'declined' || s === 'error') {
    return 'failed';
  }
  return 'pending';
}

async function novacRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const { secretKey, baseUrl } = getNovacConfig();
  const url = `${baseUrl}${endpoint}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string> | undefined),
  };

  const response = await fetch(url, {
    ...options,
    headers,
    signal: options.signal || AbortSignal.timeout(25000),
  });

  const json = await response.json().catch(() => ({
    status: false,
    message: `Invalid JSON response from Novac (HTTP ${response.status})`,
  }));

  if (!response.ok || json?.status === false) {
    console.error('[Novac] request failed', { endpoint, status: response.status, body: JSON.stringify(json).slice(0, 1500) });
    throw new Error(json?.message || `Novac API error (HTTP ${response.status})`);
  }

  return json as T;
}

export class NovacService {
  /**
   * Initiates a Novac hosted Prebuilt Checkout session via POST /api/v1/paymentlink/initiate.
   * Note: Voxy stores amounts in kobo; Novac expects major currency units (Naira).
   */
  static async initiatePayment(params: NovacInitiateParams): Promise<NovacInitiateResult> {
    const amountNaira = Number((params.amountKobo / 100).toFixed(2));
    const currency = params.currency || 'NGN';
    const { publicKey, secretKey, paymentLinkReference: defaultLinkRef } = getNovacConfig();
    const paymentLinkReference = params.paymentLinkReference || defaultLinkRef;

    if (isNovacMockMode()) {
      const mockUrl = `https://www.app.novacpayment.com/pay/mock?reference=${encodeURIComponent(params.reference)}&amount=${amountNaira}`;
      return {
        transactionReference: params.reference,
        paymentRedirectUrl: mockUrl,
        amountNaira,
        statusCode: '01',
        raw: {
          status: true,
          mock: true,
          message: 'Mock Novac transaction initialized successfully',
          data: {
            transactionReference: params.reference,
            amount: amountNaira,
            currency,
            statusCode: '01',
            paymentRedirectUrl: mockUrl,
          },
        },
      };
    }

    const nameParts = (params.customerName || 'Voxy Customer').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Voxy';
    const lastName = nameParts.slice(1).join(' ') || 'Customer';

    // Prefer /api/v1/initiate with NOVAC_PUBLIC_KEY so test keys (nc_testpk_...)
    // stay in test environment (dashboard payment links are bound to live keys).
    const useDirectInitiate = Boolean(publicKey);
    if (!useDirectInitiate && !paymentLinkReference) {
      throw new Error('NOVAC_PUBLIC_KEY or NOVAC_PAYMENT_LINK_REFERENCE is required.');
    }

    const endpoint = useDirectInitiate ? '/api/v1/initiate' : '/api/v1/paymentlink/initiate';
    const authKey = useDirectInitiate ? publicKey : secretKey;

    const payload: Record<string, any> = {
      ...(useDirectInitiate ? { transactionReference: params.reference } : { paymentLinkReference, reference: params.reference }),
      amount: amountNaira,
      currency,
      ...(params.callbackUrl ? { redirectUrl: params.callbackUrl } : {}),
      metaData: JSON.stringify({
        ...(params.metadata || {}),
        voxyReference: params.reference,
      }),
      checkoutCustomerData: {
        email: params.email || 'customer@voxy.app',
        firstName,
        lastName,
        phoneNumber: params.metadata?.phoneNumber || '08000000000',
      },
      checkoutCustomizationData: {
        paymentDescription: `Voxy payment (${params.reference})`,
      },
    };

    const res = await novacRequest<any>(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authKey}`,
      },
      body: JSON.stringify(payload),
    });

    const data = res?.data || res;
    const paymentRedirectUrl = data?.paymentRedirectUrl || data?.redirectUrl || data?.checkoutUrl;
    const transactionReference = data?.transactionReference || data?.reference || params.reference;

    if (!paymentRedirectUrl) {
      throw new Error(res?.message || 'Novac did not return a paymentRedirectUrl');
    }

    return {
      transactionReference,
      paymentRedirectUrl,
      amountNaira,
      statusCode: data?.statusCode,
      raw: res,
    };
  }

  /**
   * Verifies a Novac transaction server-side via GET /api/v1/checkout/{transactionRef}/verify.
   */
  static async verifyPayment(transactionRef: string): Promise<NovacVerifyResult> {
    if (isNovacMockMode()) {
      return {
        status: 'successful',
        normalizedStatus: 'successful',
        reference: transactionRef,
        providerReference: `NVC_MOCK_${transactionRef}`,
        amountNaira: 0,
        amountKobo: 0,
        currency: 'NGN',
        channel: 'card',
        paidAt: new Date().toISOString(),
        customer: { email: 'customer@voxy.app' },
        raw: {
          status: true,
          mock: true,
          data: {
            transactionReference: transactionRef,
            status: 'successful',
            currency: 'NGN',
            channel: 'card',
            paidAt: new Date().toISOString(),
          },
        },
      };
    }

    const res = await novacRequest<any>(
      `/api/v1/checkout/${encodeURIComponent(transactionRef)}/verify`,
      { method: 'GET' }
    );

    const data = res?.data || res;
    const rawStatus = data?.status || data?.transactionStatus || 'pending';
    const normalizedStatus = normalizeNovacStatus(rawStatus);
    const amountNaira = Number(data?.amount ?? 0);
    const amountKobo = Math.round(amountNaira * 100);

    return {
      status: String(rawStatus),
      normalizedStatus,
      reference: data?.transactionReference || data?.reference || transactionRef,
      providerReference: data?.transactionReference || (data?.id ? String(data.id) : null),
      amountNaira,
      amountKobo,
      currency: data?.currency || 'NGN',
      channel: data?.channel || data?.paymentMethod || 'card',
      paidAt: data?.paidAt || data?.paid_at || data?.createdAt || null,
      customer: {
        email: data?.customer?.email || data?.customerEmail,
        name: data?.customer?.name || data?.customerName,
      },
      raw: res,
    };
  }

  /**
   * Validates incoming Novac webhook requests by IP allowlist and optional HMAC signature.
   * Always pair with server-side verifyPayment() before fulfilling.
   */
  static validateWebhookRequest(params: {
    clientIp?: string | null;
    signature?: string | null;
    rawBody: string;
  }): { valid: boolean; reason?: string } {
    const { allowedWebhookIp, webhookSecret } = getNovacConfig();

    if (allowedWebhookIp) {
      const allowedList = allowedWebhookIp
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean);
      const clientIps = (params.clientIp || '')
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean);

      const ipMatched = clientIps.some((ip) => allowedList.includes(ip));
      if (!ipMatched) {
        return { valid: false, reason: 'WEBHOOK_IP_NOT_ALLOWED' };
      }
    }

    if (webhookSecret && params.signature) {
      const expected = crypto
        .createHmac('sha256', webhookSecret)
        .update(params.rawBody)
        .digest('hex');

      const sigBuf = Buffer.from(params.signature);
      const expBuf = Buffer.from(expected);
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return { valid: false, reason: 'INVALID_WEBHOOK_SIGNATURE' };
      }
    }

    return { valid: true };
  }

  /**
   * Parses a Novac webhook payload into a normalized event object.
   */
  static parseWebhookPayload(rawBody: string) {
    const payload = JSON.parse(rawBody);
    const data = payload?.data || {};
    const transactionReference = data?.transactionReference || data?.reference || payload?.reference || '';
    const notifyType = payload?.notifyType || payload?.event || data?.status || 'unknown';
    const normalizedStatus = normalizeNovacStatus(data?.status || notifyType);
    const providerEventId = payload?.id
      ? String(payload.id)
      : `novac_${transactionReference}_${notifyType}_${normalizedStatus}`;

    return {
      payload,
      notify: payload?.notify || 'transaction',
      notifyType: String(notifyType),
      normalizedStatus,
      transactionReference: String(transactionReference),
      providerEventId,
      data,
    };
  }
}
