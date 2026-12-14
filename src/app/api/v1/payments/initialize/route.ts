import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getAuthUser } from '@/lib/auth';
import { successResponse, errorResponse } from '@/lib/response';
import { logRequest } from '@/lib/logger';
import { PaymentService } from '@/lib/services/payment-service';

const initiateSchema = z.object({
  purpose: z.enum(['ORDER', 'VOXY_POINTS', 'SUBSCRIPTION']).optional(),
  businessId: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
  packageId: z.enum(['starter_vp', 'growth_vp', 'scale_vp']).optional(),
  points: z.number().int().positive().optional(),
  plan: z.enum(['starter', 'business']).optional(),
  customerEmail: z.string().email().optional(),
  customerName: z.string().optional(),
  callbackUrl: z.string().url().optional(),
});

// POST /api/v1/payments/initialize
// Auth: bearer token (businessId defaults to authenticated businessId)
export async function POST(req: NextRequest) {
  const startTime = Date.now();
  const auth = getAuthUser(req);
  const path = '/api/v1/payments/initialize';

  if (!auth) {
    logRequest({ method: 'POST', path, status: 401, latencyMs: Date.now() - startTime, error: 'Unauthorized' });
    return errorResponse('UNAUTHORIZED', 'Invalid or missing access token', 401);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const parseResult = initiateSchema.safeParse(body);

    if (!parseResult.success) {
      const issue = parseResult.error.issues[0];
      logRequest({ method: 'POST', path, status: 400, latencyMs: Date.now() - startTime, userId: auth.businessId, error: issue.message });
      return errorResponse('VALIDATION_ERROR', issue.message, 400);
    }

    const data = parseResult.data;
    const businessId = data.businessId || auth.businessId;

    if (auth.businessId !== businessId) {
      logRequest({ method: 'POST', path, status: 403, latencyMs: Date.now() - startTime, userId: auth.businessId, error: 'Forbidden' });
      return errorResponse('FORBIDDEN', 'You can only initialize payments for your own business', 403);
    }

    const purpose = data.purpose || (data.orderId ? 'ORDER' : data.plan ? 'SUBSCRIPTION' : 'VOXY_POINTS');

    const result = await PaymentService.initiatePayment({
      purpose,
      businessId,
      orderId: data.orderId,
      packageId: data.packageId,
      points: data.points,
      plan: data.plan,
      customerEmail: data.customerEmail,
      customerName: data.customerName,
      callbackUrl: data.callbackUrl,
    });

    logRequest({ method: 'POST', path, status: 201, latencyMs: Date.now() - startTime, userId: auth.businessId });
    return successResponse(result, 201);
  } catch (err: any) {
    const message = err.message || 'Internal server error';
    const status = message.startsWith('FORBIDDEN')
      ? 403
      : message.includes('NOT_FOUND')
        ? 404
        : 400;
    logRequest({ method: 'POST', path, status, latencyMs: Date.now() - startTime, userId: auth.businessId, error: message });
    return errorResponse('PAYMENT_INITIALIZATION_FAILED', message, status);
  }
}
