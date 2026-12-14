import { prisma } from '@/lib/prisma';
import { NovacService, isNovacMockMode, NovacVerifyResult } from './novac';
import { ReceiptService } from './receipt-service';
import { OperationsService } from './operations-service';
import crypto from 'crypto';

export type PaymentPurpose = 'ORDER' | 'VOXY_POINTS' | 'SUBSCRIPTION';

export const VOXY_POINT_PACKAGES: Record<string, { points: number; amountKobo: number; label: string }> = {
  starter_vp: { points: 100, amountKobo: 100_000, label: '100 Voxy Points' },
  growth_vp: { points: 500, amountKobo: 450_000, label: '500 Voxy Points' },
  scale_vp: { points: 1000, amountKobo: 800_000, label: '1,000 Voxy Points' },
};

export const SUBSCRIPTION_PLANS: Record<string, { plan: 'starter' | 'business'; amountKobo: number; durationDays: number; label: string }> = {
  starter: { plan: 'starter', amountKobo: 1_500_000, durationDays: 30, label: 'Starter Monthly Plan' },
  business: { plan: 'business', amountKobo: 4_500_000, durationDays: 30, label: 'Business Monthly Plan' },
};

export interface InitiatePaymentParams {
  purpose?: PaymentPurpose;
  businessId: string;
  orderId?: string;
  customerEmail?: string;
  customerName?: string;
  callbackUrl?: string;
  // Voxy Points options
  packageId?: string;
  points?: number;
  // Subscription options
  plan?: 'starter' | 'business';
  metadata?: Record<string, any>;
}

function getAppBaseUrl(): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(configured);
  if (configured && !(process.env.VERCEL === '1' && isLocalhost)) {
    return configured;
  }
  const vercelHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (vercelHost) {
    return `https://${vercelHost.replace(/\/$/, '')}`;
  }
  return configured || 'http://localhost:3000';
}

async function sendReceiptEmailIfPossible(receipt: any) {
  try {
    const email = receipt?.customer?.email;
    if (!email || email === 'customer@voxy.app' || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
      return;
    }
    const mailerMod = await import('@/lib/mailer');
    if (typeof mailerMod?.sendMail === 'function') {
      const amountNaira = ((receipt.amountKobo || 0) / 100).toLocaleString('en-NG', {
        minimumFractionDigits: 2,
      });
      await mailerMod.sendMail({
        to: email,
        subject: `Payment Receipt ${receipt.receiptNumber} — ${receipt.business?.name || 'Voxy'}`,
        html: `
          <div style="font-family:sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">
            <h2 style="margin-top:0;">Payment Confirmed</h2>
            <p>Thank you for your payment to <strong>${receipt.business?.name || 'Voxy Merchant'}</strong>.</p>
            <p><strong>Receipt:</strong> ${receipt.receiptNumber}</p>
            <p><strong>Amount Paid:</strong> NGN ${amountNaira}</p>
            <p><strong>Reference:</strong> ${receipt.payment?.reference || ''}</p>
          </div>
        `,
      });
    }
  } catch (err: any) {
    console.warn('[PaymentService] Receipt email warning:', err?.message);
  }
}

async function sendOwnerNotificationEmailIfPossible(payment: any, receipt: any) {
  try {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return;
    const business = await prisma.business.findUnique({
      where: { id: payment.businessId },
      select: { email: true, name: true },
    });
    if (!business?.email) return;

    const mailerMod = await import('@/lib/mailer');
    if (typeof mailerMod?.sendMail === 'function') {
      const amountNaira = ((payment.amountKobo || 0) / 100).toLocaleString('en-NG', {
        minimumFractionDigits: 2,
      });
      await mailerMod.sendMail({
        to: business.email,
        subject: `New Payment Received: NGN ${amountNaira} — ${business.name}`,
        html: `
          <div style="font-family:sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">
            <h2 style="margin-top:0;color:#00D18F;">Payment Received</h2>
            <p>Hi <strong>${business.name}</strong>, a payment has been verified via Novac.</p>
            <p><strong>Purpose:</strong> ${payment.purpose}</p>
            <p><strong>Amount:</strong> NGN ${amountNaira}</p>
            <p><strong>Reference:</strong> ${payment.reference}</p>
            ${receipt?.receiptNumber ? `<p><strong>Receipt:</strong> ${receipt.receiptNumber}</p>` : ''}
          </div>
        `,
      });
    }
  } catch (err: any) {
    console.warn('[PaymentService] Owner notification email warning:', err?.message);
  }
}

async function appendConversationConfirmationIfPossible(payment: any, receipt: any) {
  try {
    if (!payment.orderId) return;
    const order = await prisma.order.findUnique({
      where: { id: payment.orderId },
      select: { conversationId: true },
    });
    if (!order?.conversationId) return;

    const conversation = await prisma.conversation.findUnique({
      where: { id: order.conversationId },
      select: { id: true, messages: true },
    });
    if (!conversation) return;

    const existingMessages = Array.isArray(conversation.messages) ? conversation.messages : [];
    const alreadyConfirmed = existingMessages.some(
      (m: any) => m?.paymentReference === payment.reference && m?.type === 'payment_confirmation'
    );
    if (alreadyConfirmed) return;

    const amountNaira = ((payment.amountKobo || 0) / 100).toLocaleString('en-NG');
    const receiptLine = receipt?.receiptNumber ? ` Your receipt number is **${receipt.receiptNumber}**.` : '';

    const confirmationMsg = {
      id: `pay_conf_${payment.id}`,
      role: 'assistant',
      sender: 'ai',
      type: 'payment_confirmation',
      paymentReference: payment.reference,
      content: `Payment of ₦${amountNaira} confirmed! Thank you for your order (Ref: \`${payment.reference}\`).${receiptLine}`,
      timestamp: new Date().toISOString(),
    };

    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { messages: [...existingMessages, confirmationMsg] },
    });
  } catch (err: any) {
    console.warn('[PaymentService] Conversation confirmation append warning:', err?.message);
  }
}

export class PaymentService {
  /**
   * Backward-compatible alias for initiatePayment.
   */
  static async initializePayment(params: InitiatePaymentParams) {
    return PaymentService.initiatePayment(params);
  }

  /**
   * Centralized Novac payment initiation for:
   * - ORDER (customer order checkout)
   * - VOXY_POINTS (business Voxy Points wallet top-up)
   * - SUBSCRIPTION (Starter / Business plan activation/renewal)
   */
  static async initiatePayment(params: InitiatePaymentParams) {
    const purpose: PaymentPurpose = params.purpose || (params.orderId ? 'ORDER' : 'VOXY_POINTS');
    const { businessId, callbackUrl } = params;

    const business = await prisma.business.findUnique({ where: { id: businessId } });
    if (!business) {
      throw new Error('BUSINESS_NOT_FOUND: Business does not exist');
    }

    let amountKobo = 0;
    let currency = 'NGN';
    let orderId: string | null = null;
    let customerId: string | null = null;
    let email = params.customerEmail || business.email || 'customer@voxy.app';
    let customerName = params.customerName || business.name;
    const extraMetadata: Record<string, any> = { ...(params.metadata || {}), purpose };

    if (purpose === 'ORDER') {
      if (!params.orderId) {
        throw new Error('VALIDATION_ERROR: orderId is required for ORDER payments');
      }
      const order = await prisma.order.findUnique({
        where: { id: params.orderId },
        include: { customer: true },
      });
      if (!order) {
        throw new Error('ORDER_NOT_FOUND: Order does not exist');
      }
      if (order.businessId !== businessId) {
        throw new Error('FORBIDDEN: Order does not belong to this business');
      }
      if (order.status === 'paid') {
        throw new Error('ALREADY_PAID: Order has already been paid');
      }
      if (order.status === 'cancelled') {
        throw new Error('ORDER_CANCELLED: Cannot pay for a cancelled order');
      }
      if (order.totalKobo <= 0) {
        throw new Error('INVALID_AMOUNT: Order total must be greater than zero');
      }

      orderId = order.id;
      customerId = order.customerId;
      amountKobo = order.totalKobo;
      currency = order.currency || 'NGN';
      email = params.customerEmail || order.customer?.email || 'customer@voxy.app';
      customerName = params.customerName || order.customer?.name || 'Customer';
      extraMetadata.orderId = order.id;
      extraMetadata.customerId = order.customerId;
    } else if (purpose === 'VOXY_POINTS') {
      let pointsToCredit = 0;
      if (params.packageId && VOXY_POINT_PACKAGES[params.packageId]) {
        const pkg = VOXY_POINT_PACKAGES[params.packageId];
        pointsToCredit = pkg.points;
        amountKobo = pkg.amountKobo;
        extraMetadata.packageId = params.packageId;
      } else if (params.points && params.points > 0) {
        pointsToCredit = Math.floor(params.points);
        // Standard rate: ₦10 (1000 kobo) per Voxy Point
        amountKobo = pointsToCredit * 1000;
      } else {
        throw new Error('VALIDATION_ERROR: Valid packageId or positive points is required for VOXY_POINTS');
      }
      extraMetadata.points = pointsToCredit;
    } else if (purpose === 'SUBSCRIPTION') {
      const planKey = String(params.plan || '').toLowerCase();
      const planDef = SUBSCRIPTION_PLANS[planKey];
      if (!planDef) {
        throw new Error('VALIDATION_ERROR: plan must be starter or business');
      }
      amountKobo = planDef.amountKobo;
      extraMetadata.plan = planDef.plan;
      extraMetadata.durationDays = planDef.durationDays;
    }

    const reference = `NVC_${purpose}_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;

    const payment = await prisma.payment.create({
      data: {
        businessId,
        purpose,
        ownerId: businessId,
        orderId,
        customerId,
        provider: 'novac',
        reference,
        amountKobo,
        currency,
        status: 'PENDING',
        metadata: {
          ...extraMetadata,
          customerName,
          customerEmail: email,
        },
      },
    });

    const appUrl = getAppBaseUrl();
    const defaultCallback =
      purpose === 'ORDER' && business.slug
        ? `${appUrl}/api/v1/payments/callback?slug=${encodeURIComponent(business.slug)}&reference=${encodeURIComponent(reference)}`
        : `${appUrl}/api/v1/payments/callback?reference=${encodeURIComponent(reference)}&purpose=${encodeURIComponent(purpose)}`;

    const novacInit = await NovacService.initiatePayment({
      email,
      amountKobo,
      currency,
      reference,
      callbackUrl: callbackUrl || defaultCallback,
      customerName,
      metadata: {
        paymentId: payment.id,
        purpose,
        businessId,
        orderId,
        customerId,
      },
    });

    const updatedPayment = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        providerReference: novacInit.transactionReference,
      },
    });

    if (purpose === 'ORDER' && orderId) {
      await OperationsService.logAgentActivity({
        businessId,
        customerId: customerId || undefined,
        action: 'PAYMENT_REQUEST',
        resourceType: 'order',
        resourceId: orderId,
        details: {
          provider: 'novac',
          reference,
          amountKobo,
          paymentRedirectUrl: novacInit.paymentRedirectUrl,
        },
      });
    } else {
      await OperationsService.logAuditEvent({
        businessId,
        actorType: 'BUSINESS_USER',
        actorId: businessId,
        action: `PAYMENT_INITIATED_${purpose}`,
        resourceType: 'payment',
        resourceId: payment.id,
        metadata: { reference, amountKobo, purpose },
      });
    }

    return {
      payment: updatedPayment,
      paymentRedirectUrl: novacInit.paymentRedirectUrl,
      authorizationUrl: novacInit.paymentRedirectUrl,
      reference,
      providerReference: novacInit.transactionReference,
    };
  }

  /**
   * Server-side payment verification against Novac GET /api/v1/checkout/{transactionRef}/verify.
   * Never trusts frontend redirect or webhook payload alone.
   */
  static async verifyPayment(reference: string, options: { allowReversalCheck?: boolean } = {}) {
    const payment = await prisma.payment.findFirst({
      where: {
        OR: [{ reference }, { providerReference: reference }],
      },
      include: { order: true, business: true },
    });

    if (!payment) {
      throw new Error('PAYMENT_NOT_FOUND: Local payment record not found');
    }

    // Idempotency: already fulfilled (unless checking for a post-success reversal)
    if (payment.status === 'SUCCESS' && payment.fulfilledAt && !options.allowReversalCheck) {
      const receipt = payment.orderId ? await ReceiptService.getReceiptByPayment(payment.id) : null;
      return { payment, receipt, status: 'successful', alreadyProcessed: true };
    }

    if (payment.status === 'REVERSED') {
      throw new Error('PAYMENT_FAILED: Novac transaction status is reversed');
    }

    const verifyData = await NovacService.verifyPayment(payment.providerReference || payment.reference);

    // Handle non-final states safely without failing or fulfilling
    if (verifyData.normalizedStatus === 'pending' || verifyData.normalizedStatus === 'verification_pending') {
      const dbStatus = verifyData.normalizedStatus === 'verification_pending' ? 'VERIFICATION_PENDING' : 'PENDING';
      const updated = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: dbStatus,
          rawVerifyResponse: verifyData.raw,
        },
      });
      return {
        payment: updated,
        receipt: null,
        status: verifyData.normalizedStatus,
        pending: true,
        alreadyProcessed: false,
      };
    }

    // Handle terminal non-success states (failed, abandoned, reversed)
    if (verifyData.normalizedStatus !== 'successful') {
      const statusMap: Record<string, string> = {
        failed: 'FAILED',
        abandoned: 'ABANDONED',
        reversed: 'REVERSED',
      };
      const targetStatus = statusMap[verifyData.normalizedStatus] || 'FAILED';

      await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: targetStatus,
          rawVerifyResponse: verifyData.raw,
        },
      });

      if (verifyData.normalizedStatus === 'reversed') {
        await PaymentService.handlePaymentReversal(payment.id);
      }

      throw new Error(`PAYMENT_FAILED: Novac transaction status is ${verifyData.normalizedStatus}`);
    }

    // Verify amount & currency when not in mock mode (mock returns 0 amount)
    if (!isNovacMockMode()) {
      if (verifyData.amountKobo !== payment.amountKobo) {
        await prisma.payment.update({
          where: { id: payment.id },
          data: { status: 'FAILED', rawVerifyResponse: verifyData.raw },
        });
        throw new Error(
          `AMOUNT_MISMATCH: Expected ${payment.amountKobo} Kobo, Novac reported ${verifyData.amountKobo} Kobo`
        );
      }

      if (verifyData.currency.toUpperCase() !== payment.currency.toUpperCase()) {
        await prisma.payment.update({
          where: { id: payment.id },
          data: { status: 'FAILED', rawVerifyResponse: verifyData.raw },
        });
        throw new Error(
          `CURRENCY_MISMATCH: Expected ${payment.currency}, Novac reported ${verifyData.currency}`
        );
      }
    }

    return PaymentService.fulfillPayment(payment.id, verifyData);
  }

  /**
   * Atomically fulfills a verified Novac payment according to its purpose:
   * - ORDER: mark order paid, deduct stock, credit merchant wallet, issue & email receipt
   * - VOXY_POINTS: credit Business.voxyPoints and log VoxyPointTransaction
   * - SUBSCRIPTION: activate/extend Business subscription and log SubscriptionPayment
   */
  static async fulfillPayment(paymentId: string, verifyData?: NovacVerifyResult) {
    const initialPayment = await prisma.payment.findUnique({ where: { id: paymentId } });
    if (initialPayment && initialPayment.status === 'SUCCESS' && initialPayment.fulfilledAt) {
      const receipt = initialPayment.orderId
        ? await ReceiptService.getReceiptByPayment(initialPayment.id)
        : null;
      return { payment: initialPayment, receipt, status: 'successful', alreadyProcessed: true };
    }

    const txResult = await prisma.$transaction(
      async (tx) => {
        const payment = await tx.payment.findUnique({ where: { id: paymentId } });
        if (!payment) {
          throw new Error('Payment record missing during fulfilment');
        }
        if (payment.status === 'SUCCESS' && payment.fulfilledAt) {
          return { payment, claimed: false };
        }

        // Atomic concurrency lock: only one worker can claim fulfilledAt === null
        const now = new Date();
        const claim = await tx.payment.updateMany({
          where: { id: payment.id, fulfilledAt: null },
          data: {
            status: 'SUCCESS',
            paidAt: verifyData?.paidAt ? new Date(verifyData.paidAt) : now,
            fulfilledAt: now,
            channel: verifyData?.channel || 'card',
            providerReference: verifyData?.providerReference || payment.providerReference,
            ...(verifyData?.raw ? { rawVerifyResponse: verifyData.raw } : {}),
          },
        });

        if (claim.count === 0) {
          const existing = await tx.payment.findUnique({ where: { id: payment.id } });
          return { payment: existing || payment, claimed: false };
        }

        const updated = await tx.payment.findUniqueOrThrow({ where: { id: payment.id } });

        const meta = (payment.metadata as Record<string, any>) || {};

        if (payment.purpose === 'VOXY_POINTS') {
          const existingVpTx = await tx.voxyPointTransaction.findUnique({
            where: { paymentId: payment.id },
          });
          if (!existingVpTx) {
            const points = Number(meta.points || Math.floor(payment.amountKobo / 1000));
            await tx.voxyPointTransaction.create({
              data: {
                businessId: payment.businessId,
                paymentId: payment.id,
                points,
                amountKobo: payment.amountKobo,
                type: 'CREDIT',
                reference: `VP_${payment.reference}`,
                description: `Voxy Points top-up (${points} VP)`,
                metadata: { paymentReference: payment.reference },
              },
            });

            await tx.business.update({
              where: { id: payment.businessId },
              data: { voxyPoints: { increment: points } },
            });
          }
        } else if (payment.purpose === 'SUBSCRIPTION') {
          const existingSub = await tx.subscriptionPayment.findUnique({
            where: { paymentId: payment.id },
          });
          if (!existingSub) {
            const plan = (meta.plan === 'business' ? 'business' : 'starter') as 'starter' | 'business';
            const durationDays = Number(meta.durationDays || 30);
            const business = await tx.business.findUnique({ where: { id: payment.businessId } });

            const baseDate =
              business?.subscriptionExpiresAt && business.subscriptionExpiresAt > now
                ? business.subscriptionExpiresAt
                : now;
            const periodEnd = new Date(baseDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

            await tx.subscriptionPayment.create({
              data: {
                businessId: payment.businessId,
                paymentId: payment.id,
                plan,
                amountKobo: payment.amountKobo,
                currency: payment.currency,
                periodStart: now,
                periodEnd,
                status: 'ACTIVE',
              },
            });

            await tx.business.update({
              where: { id: payment.businessId },
              data: {
                subscriptionPlan: plan,
                subscriptionStatus: 'active',
                subscriptionExpiresAt: periodEnd,
              },
            });
          }
        } else if (payment.orderId) {
          // ORDER fulfilment
          const paidOrder = await tx.order.update({
            where: { id: payment.orderId },
            data: { status: 'paid' },
            include: { items: true },
          });

          for (const item of paidOrder.items) {
            const product = await tx.product.findUnique({ where: { id: item.productId } });
            if (product && product.stockQuantity !== null && product.stockQuantity !== undefined) {
              if (product.stockQuantity < item.quantity) {
                throw new Error(
                  `OUT_OF_STOCK_ON_PAYMENT: "${product.name}" only has ${product.stockQuantity} unit(s) left but order requires ${item.quantity}.`
                );
              }
              const newQty = product.stockQuantity - item.quantity;
              await tx.product.update({
                where: { id: product.id },
                data: {
                  stockQuantity: newQty,
                  ...(newQty === 0 ? { isAvailable: false } : {}),
                },
              });
            }
          }

          const ledgerRef = `LEDGER_CREDIT_${payment.id}`;
          const existingLedger = await tx.ledgerTransaction.findFirst({
            where: { reference: ledgerRef },
          });

          if (!existingLedger) {
            let wallet = await tx.businessWallet.findUnique({ where: { businessId: payment.businessId } });
            if (!wallet) {
              wallet = await tx.businessWallet.create({
                data: {
                  businessId: payment.businessId,
                  currency: payment.currency,
                  availableBalanceKobo: 0,
                  pendingBalanceKobo: 0,
                },
              });
            }

            await tx.ledgerTransaction.create({
              data: {
                businessId: payment.businessId,
                walletId: wallet.id,
                amountKobo: payment.amountKobo,
                currency: payment.currency,
                type: 'CREDIT',
                reference: ledgerRef,
                source: 'PAYMENT',
                paymentId: payment.id,
                orderId: payment.orderId,
                status: 'COMPLETED',
                metadata: {
                  paymentReference: payment.reference,
                  provider: 'novac',
                  creditedAt: now.toISOString(),
                },
              },
            });

            await tx.businessWallet.update({
              where: { id: wallet.id },
              data: { availableBalanceKobo: { increment: payment.amountKobo } },
            });
          }
        }

        return { payment: updated, claimed: true };
      },
      { timeout: 30000 }
    );

    const updatedPayment = txResult.payment;
    if (!txResult.claimed) {
      const receipt = updatedPayment.orderId
        ? await ReceiptService.getReceiptByPayment(updatedPayment.id)
        : null;
      return { payment: updatedPayment, receipt, status: 'successful', alreadyProcessed: true };
    }

    let receipt = null;
    if (updatedPayment.purpose === 'ORDER' && updatedPayment.orderId && updatedPayment.customerId) {
      receipt = await ReceiptService.generateReceipt({
        paymentId: updatedPayment.id,
        orderId: updatedPayment.orderId,
        businessId: updatedPayment.businessId,
        customerId: updatedPayment.customerId,
      });
      await sendReceiptEmailIfPossible(receipt);
      await appendConversationConfirmationIfPossible(updatedPayment, receipt);
    }

    await sendOwnerNotificationEmailIfPossible(updatedPayment, receipt);

    await OperationsService.logAuditEvent({
      businessId: updatedPayment.businessId,
      actorType: 'SYSTEM',
      action: `PAYMENT_FULFILLED_${updatedPayment.purpose}`,
      resourceType: 'payment',
      resourceId: updatedPayment.id,
      metadata: {
        provider: 'novac',
        reference: updatedPayment.reference,
        amountKobo: updatedPayment.amountKobo,
      },
    });

    await OperationsService.createAlert({
      businessId: updatedPayment.businessId,
      type: 'PAYMENT_SUCCESS',
      title: 'Payment Received',
      message: `Received NGN ${(updatedPayment.amountKobo / 100).toFixed(2)} via Novac (${updatedPayment.purpose}).`,
      metadata: {
        paymentId: updatedPayment.id,
        orderId: updatedPayment.orderId,
        purpose: updatedPayment.purpose,
      },
    });

    return { payment: updatedPayment, receipt, status: 'successful', alreadyProcessed: false };
  }

  /**
   * Handles reversed transactions cleanly, atomically, and idempotently.
   * If the payment was previously fulfilled, reverses points / subscription / order+wallet credit.
   */
  static async handlePaymentReversal(paymentId: string) {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) return;

    await prisma.$transaction(async (tx) => {
      const current = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!current) return;

      await tx.payment.update({
        where: { id: current.id },
        data: { status: 'REVERSED' },
      });

      if (!current.fulfilledAt) {
        return; // Nothing was fulfilled yet, no balance/points/sub to reverse
      }

      if (current.purpose === 'VOXY_POINTS') {
        const revRef = `VP_REV_${current.reference}`;
        const existingRev = await tx.voxyPointTransaction.findUnique({ where: { reference: revRef } });
        if (!existingRev) {
          const origTx = await tx.voxyPointTransaction.findUnique({ where: { paymentId: current.id } });
          const pointsToReverse = origTx ? origTx.points : Math.floor(current.amountKobo / 1000);
          if (pointsToReverse > 0) {
            await tx.voxyPointTransaction.create({
              data: {
                businessId: current.businessId,
                points: -pointsToReverse,
                amountKobo: -current.amountKobo,
                type: 'DEBIT',
                reference: revRef,
                description: `Reversal of Voxy Points payment ${current.reference}`,
                metadata: { reversedPaymentId: current.id },
              },
            });
            await tx.business.update({
              where: { id: current.businessId },
              data: { voxyPoints: { decrement: pointsToReverse } },
            });
          }
        }
      } else if (current.purpose === 'SUBSCRIPTION') {
        await tx.subscriptionPayment.updateMany({
          where: { paymentId: current.id, status: 'ACTIVE' },
          data: { status: 'REVERSED' },
        });
        await tx.business.update({
          where: { id: current.businessId },
          data: { subscriptionStatus: 'inactive' },
        });
      } else if (current.orderId) {
        const revLedgerRef = `LEDGER_REVERSAL_${current.id}`;
        const existingRev = await tx.ledgerTransaction.findUnique({ where: { reference: revLedgerRef } });
        if (!existingRev) {
          const wallet = await tx.businessWallet.findUnique({ where: { businessId: current.businessId } });
          if (wallet) {
            await tx.ledgerTransaction.create({
              data: {
                businessId: current.businessId,
                walletId: wallet.id,
                amountKobo: -current.amountKobo,
                currency: current.currency,
                type: 'REVERSAL',
                reference: revLedgerRef,
                source: 'REFUND',
                paymentId: current.id,
                orderId: current.orderId,
                status: 'COMPLETED',
                metadata: { paymentReference: current.reference, reversedAt: new Date().toISOString() },
              },
            });
            await tx.businessWallet.update({
              where: { id: wallet.id },
              data: { availableBalanceKobo: { decrement: current.amountKobo } },
            });
          }
        }
        await tx.order.update({
          where: { id: current.orderId },
          data: { status: 'cancelled' },
        });
      }
    });

    await OperationsService.createAlert({
      businessId: payment.businessId,
      type: 'PAYMENT_FAILED',
      title: 'Payment Reversed',
      message: `Payment ${payment.reference} (NGN ${(payment.amountKobo / 100).toFixed(2)}) was reversed.`,
      metadata: { paymentId: payment.id, reference: payment.reference },
    });

    await OperationsService.logAuditEvent({
      businessId: payment.businessId,
      actorType: 'WEBHOOK',
      action: 'PAYMENT_REVERSED',
      resourceType: 'payment',
      resourceId: payment.id,
      metadata: { reference: payment.reference, amountKobo: payment.amountKobo },
    });
  }

  /**
   * Processes Novac webhooks safely and idempotently.
   * Validates IP/signature, records PaymentEvent, and ALWAYS verifies against Novac's API before fulfilling.
   */
  static async handleWebhook(params: {
    clientIp?: string | null;
    signature?: string | null;
    rawBody: string;
  }) {
    const validation = NovacService.validateWebhookRequest(params);
    if (!validation.valid) {
      throw new Error(`INVALID_WEBHOOK: ${validation.reason || 'Webhook validation failed'}`);
    }

    const parsed = NovacService.parseWebhookPayload(params.rawBody);
    const { payload, notifyType, transactionReference, providerEventId } = parsed;

    const existingEvent = await prisma.paymentEvent.findUnique({
      where: { providerEventId },
    });

    if (existingEvent && existingEvent.status === 'PROCESSED') {
      return { status: 'SUCCESS', message: 'Event already processed', idempotent: true };
    }

    const paymentEvent = await prisma.paymentEvent.upsert({
      where: { providerEventId },
      create: {
        providerEventId,
        eventType: notifyType,
        reference: transactionReference || 'N/A',
        payload,
        status: 'PROCESSING',
      },
      update: { status: 'PROCESSING' },
    });

    try {
      if (transactionReference) {
        const payment = await prisma.payment.findFirst({
          where: {
            OR: [
              { reference: transactionReference },
              { providerReference: transactionReference },
            ],
          },
        });

        if (payment) {
          await prisma.paymentEvent.update({
            where: { id: paymentEvent.id },
            data: { paymentId: payment.id },
          });

          try {
            await PaymentService.verifyPayment(payment.reference, {
              allowReversalCheck: parsed.normalizedStatus === 'reversed',
            });
          } catch (verifyErr: any) {
            // Terminal non-success (failed/abandoned/reversed) already updates Payment status
            if (!String(verifyErr?.message || '').startsWith('PAYMENT_FAILED')) {
              throw verifyErr;
            }
          }
        }
      }

      await prisma.paymentEvent.update({
        where: { id: paymentEvent.id },
        data: { status: 'PROCESSED', processedAt: new Date() },
      });

      return { status: 'SUCCESS', message: 'Novac webhook processed successfully', idempotent: false };
    } catch (err: any) {
      await prisma.paymentEvent.update({
        where: { id: paymentEvent.id },
        data: { status: 'FAILED', error: err.message },
      });
      throw err;
    }
  }
}
