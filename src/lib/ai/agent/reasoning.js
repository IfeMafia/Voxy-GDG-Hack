/**
 * Reasoning-layer boundary.
 *
 * This is the seam between "the app decided what to ask" and "a model produced a
 * grounded answer." It defines the request/response shape ({@link ReasoningRequest}
 * / {@link ReasoningResponse}) and delegates to the existing unified interface
 * (`generateAIResponse` → `generateAI`), which already carries the resilient
 * provider chain, circuit breaker, security scanning, and observability.
 *
 * S2 + Tool Execution additions:
 *   - System-instruction builder (`buildSystemInstruction`)
 *   - Conversation-context interface (`buildReasoningRequest`)
 *   - Tool Execution loop (`parseToolCall` & `executeToolCall` via `ToolRegistry`)
 *   - Structured error / fallback (`withReasoningFallback`)
 */

import { generateAIResponse } from '../core/generateAIResponse.js';
import { REASONING_MODEL } from './model.js';
import { buildSystemInstruction } from './systemInstruction.js';
import { buildReasoningRequest } from './conversationContext.js';
import { withReasoningFallback } from './fallback.js';
import { createDefaultToolRegistry } from './tools/index.js';
import { ToolPermission } from './types.js';

/**
 * Parse structured tool call JSON from model response text if present.
 * Supports:
 *   - ```json { "tool": "product_lookup", "args": { ... } } ```
 *   - { "tool": "product_lookup", "args": { ... } }
 *   - { "name": "product_lookup", "arguments": { ... } }
 *
 * @param {string} text
 * @returns {{ name: string, args: Object } | null}
 */
export function parseToolCall(rawResult) {
  if (rawResult && typeof rawResult === 'object' && Array.isArray(rawResult.tool_calls) && rawResult.tool_calls.length > 0) {
    const tc = rawResult.tool_calls[0];
    const toolName = tc.function?.name;
    let args = {};
    try {
      args = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function?.arguments || {});
    } catch {}
    if (toolName) {
      if (args && typeof args === 'object') {
        for (const k of Object.keys(args)) {
          if (args[k] === null) delete args[k];
        }
      }
      return { name: toolName, args };
    }
  }

  const text = typeof rawResult === 'string' ? rawResult : rawResult?.text;
  if (!text || typeof text !== 'string') return null;

  const jsonBlockMatch = text.match(/```(?:json)?\s*(\{\s*"(?:tool|name)"[\s\S]*?\})\s*```/i);
  const jsonStr = jsonBlockMatch ? jsonBlockMatch[1] : text.trim();

  if (!jsonStr.startsWith('{')) return null;

  try {
    const parsed = JSON.parse(jsonStr);
    const toolName = parsed.tool || parsed.name;
    const args = parsed.args || parsed.arguments || {};
    if (toolName && typeof toolName === 'string') {
      if (args && typeof args === 'object') {
        for (const k of Object.keys(args)) {
          if (args[k] === null) delete args[k];
        }
      }
      return { name: toolName, args };
    }
  } catch {
    // Not valid tool JSON
  }
  return null;
}

/**
 * Execute a tool call against the registry with permission checking and error normalization.
 *
 * @param {{ name: string, args: Object }} toolCall
 * @param {import('./tools/registry.js').ToolRegistry} registry
 * @param {string[]} grantedPermissions
 * @param {import('./types.js').AgentContext} context
 * @returns {Promise<{ ok: boolean, toolName: string, data?: *, error?: string, code?: string, contractRef?: string }>}
 */
export async function executeToolCall(toolCall, registry, grantedPermissions, context) {
  const { name, args } = toolCall;
  try {
    const tool = registry.resolve(name, grantedPermissions);
    const result = await tool.execute(args, context);
    return { ok: true, toolName: name, data: result };
  } catch (err) {
    return {
      ok: false,
      toolName: name,
      error: err.message,
      code: err.code || 'TOOL_EXECUTION_ERROR',
      contractRef: err.contractRef || null
    };
  }
}

/**
 * Run one grounded reasoning turn with iterative tool execution.
 *
 * @param {import('./types.js').ReasoningRequest & {
 *   history?: Array<*>,
 *   summary?: string,
 *   grounding?: import('./systemInstruction.js').GroundingContext,
 *   grantedPermissions?: string[],
 *   toolRegistry?: import('./tools/registry.js').ToolRegistry,
 *   context?: import('./types.js').AgentContext
 * }} request
 * @returns {Promise<import('./types.js').ReasoningResponse>}
 */
export async function runReasoning(request) {
  const req = request ?? {};

  const usesContext =
    req.history !== undefined || req.summary !== undefined || req.grounding !== undefined;

  const {
    messages,
    systemInstruction = buildSystemInstruction(),
    userId = null,
    businessId = null,
    model = REASONING_MODEL,
  } = usesContext ? buildReasoningRequest(req) : req;

  const registry = req.toolRegistry ?? req.registry ?? createDefaultToolRegistry();
  const grantedPermissions = req.grantedPermissions ??
    req.context?.grantedPermissions ??
    [ToolPermission.READ_CATALOGUE, ToolPermission.DRAFT_ORDER, ToolPermission.REQUEST_PAYMENT];

  const agentContext = {
    businessId: req.context?.businessId || businessId || req.grounding?.businessId || 'default-biz',
    grantedPermissions: req.context?.grantedPermissions || grantedPermissions,
    data: req.context?.data || req.data || null,
    confirmation: req.context?.confirmation || req.confirmation || null,
    customerId: req.context?.customerId || req.customerId || null,
    customerEmail: req.context?.customerEmail || req.customerEmail || null,
    deliveryAddress: req.context?.deliveryAddress || req.deliveryAddress || null,
    conversationId: req.context?.conversationId || req.conversationId || null,
  };

  const hasPrompt =
    typeof messages === 'string' ? messages.trim() !== '' : Array.isArray(messages) && messages.length > 0;
  if (!hasPrompt) {
    throw new Error('runReasoning requires `messages` (a non-empty history window or prompt string) or `history`.');
  }

  return withReasoningFallback(async () => {
    const toolCallsExecuted = [];
    let currentSystemInstruction = systemInstruction;

    // Build list of permitted tools
    const availableTools = registry.list().filter(t => grantedPermissions.includes(t.permission));

    let conversationHistory = Array.isArray(messages)
      ? [...messages]
      : [{ role: 'user', content: messages }];

    let responseText = '';
    let lastResult = null;
    const MAX_TOOL_LOOPS = 3;
    let loopCount = 0;

    while (loopCount < MAX_TOOL_LOOPS) {
      loopCount++;
      lastResult = await generateAIResponse(conversationHistory, currentSystemInstruction, userId, businessId, model, availableTools);
      responseText = lastResult?.text ?? '';

      const toolCall = parseToolCall(lastResult);
      if (!toolCall) {
        // No tool requested; this is the final customer-facing answer
        break;
      }

      // Execute tool call via registry
      const execResult = await executeToolCall(toolCall, registry, grantedPermissions, agentContext);
      toolCallsExecuted.push(execResult);

      const toolOutputStr = execResult.ok
        ? JSON.stringify(execResult.data)
        : `Error: ${execResult.error || 'Execution failed'}`;

      // Append assistant tool request and user tool response to history window
      conversationHistory.push({ role: 'model', content: responseText || JSON.stringify(toolCall) });

      // Extract active language instruction if present in system prompt
      const langMatch = typeof currentSystemInstruction === 'string'
        ? currentSystemInstruction.match(/Primary Conversational Language:\s*([^\.\n]+)/i)
        : null;
      const langInstruction = langMatch && langMatch[1]
        ? ` (CRITICAL: Formulate final response strictly in ${langMatch[1].trim()}. Do NOT switch to standard English after evaluating tool results.)`
        : '';

      // Never ask the model to compose or reproduce a payment URL.
      // Checkout links are rendered only from a successful, validated server tool result.
      const isSuccessfulPayment = execResult.toolName === 'payment_request' && execResult.ok;
      const toolResultContent = isSuccessfulPayment
        ? `[TOOL_RESULT for "payment_request"]: The server created a checkout successfully. Order ID: ${execResult.data?.orderId || 'N/A'}. Payment reference: ${execResult.data?.reference || 'N/A'}. Do not write, invent, quote, format, or reproduce any payment URL or Pay Now markdown. The application will render the verified checkout button separately. Confirm briefly that checkout is ready.${langInstruction}`
        : `[TOOL_RESULT for "${execResult.toolName}"]: ${toolOutputStr}\nNow evaluate this result. If payment creation failed, clearly tell the customer the payment link could not be created and ask them to try again. Never invent or display a payment URL or Pay Now button.${langInstruction}`;

      conversationHistory.push({
        role: 'user',
        content: toolResultContent,
      });
    }

    // Payment links are never trusted from model text. A button is emitted only
    // when payment_request succeeded and returned the exact allowlisted Novac URL.
    const paymentExec = toolCallsExecuted.find(
      t => t.toolName === 'payment_request' && t.ok && t.data?.authorizationUrl,
    );
    const isTrustedCheckoutUrl = (value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && (url.hostname === 'novacpayment.com' || url.hostname.endsWith('.novacpayment.com'));
      } catch {
        return false;
      }
    };

    if (paymentExec && isTrustedCheckoutUrl(paymentExec.data.authorizationUrl)) {
      const realUrl = paymentExec.data.authorizationUrl;
      responseText = String(responseText || '')
        .replace(/\[(?:Pay Now|Confirm\s*(?:&|and)\s*Pay|Proceed to Payment)\]\([^)]*\)/gi, '')
        .replace(/\[[^\]]+\]\(https?:\/\/[^)]*(?:novac|checkout|cashout|payment)[^)]*\)/gi, '')
        .replace(/https?:\/\/[^\s)<>]*(?:novac|checkout|cashout|payment)[^\s)<>]*/gi, '')
        .replace(/\bPay Now\b/gi, '')
        .trim();
      responseText = (responseText ? responseText + '\n\n' : 'Your checkout is ready. ') + '[Pay Now](' + realUrl + ')';
    } else {
      // No successful server checkout means no payment link or button,
      // regardless of what the model wrote. Preserve ordinary non-payment links.
      responseText = String(responseText || '')
        .replace(/\[(?:Pay Now|Confirm\s*(?:&|and)\s*Pay|Proceed to Payment)\]\([^)]*\)/gi, '')
        .replace(/\[[^\]]+\]\(https?:\/\/[^)]*(?:novac|checkout|cashout|payment)[^)]*\)/gi, '')
        .replace(/https?:\/\/[^\s)<>]*(?:novac|checkout|cashout|payment)[^\s)<>]*/gi, '')
        .replace(/\b(?:Pay Now|payment button|checkout button)\b/gi, '')
        .trim();
      const paymentAttempted = toolCallsExecuted.some(t => t.toolName === 'payment_request');
      const modelClaimedCheckout = /\b(?:pay now|payment link|checkout|payment button|server-generated checkout)\b/i.test(String(lastResult?.text || ''));
      const gateBlocked = toolCallsExecuted.some(t => t.toolName === 'payment_request' && !t.ok && /required before payment|explicitly confirmed|must be explicitly/i.test(t.error || ''));
      if ((paymentAttempted || modelClaimedCheckout) && !gateBlocked) {
        responseText = "I couldn't create your payment link just now. Please try again in a moment.";
      }
    }

    return {
      text: responseText,
      model: lastResult?.model,
      provider: lastResult?.providerUsed ?? lastResult?.provider,
      toolCalls: toolCallsExecuted,
      raw: lastResult,
    };
  });
}
