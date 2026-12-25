/**
 * Pinned context-cache model failure classification + 400 fallback predicates.
 *
 * Keeps the pinned fast-path in handleComboChat aligned with the main combo loop's
 * 400 failover classifier (#19, #2101, #4519, #6637): target-specific 400s such as
 * context overflow, oMLX prefill memory guard (`prefill_memory_exceeded`), parameter
 * range limits, or model-access denials drop the pin and fall through to remaining
 * combo targets, while genuinely client/body-specific 400s return immediately.
 */

import {
  checkFallbackError,
  CONTEXT_OVERFLOW_PATTERNS,
  type ProviderProfile,
} from "../accountFallback.ts";
import { parseModel } from "../model.ts";
import type { ComboErrorBody } from "./types.ts";

export const PINNED_RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const STRUCTURED_OVERFLOW_CODES = new Set([
  "context_overflow",
  "context_length_exceeded",
  "prefill_memory_exceeded",
  "prompt_too_long",
  "max_tokens_exceeded",
]);

function collectStructuredErrorSignals(errorBody: ComboErrorBody): string[] {
  if (!errorBody || typeof errorBody !== "object") return [];
  const signals: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      signals.push(value.trim());
    }
  };
  const inspectRecord = (record: Record<string, unknown>) => {
    push(record.omlx_code);
    push(record.error_type);
    push(record.code);
    push(record.type);
  };
  const top = errorBody as Record<string, unknown>;
  inspectRecord(top);
  if (errorBody.error && typeof errorBody.error === "object") {
    inspectRecord(errorBody.error as Record<string, unknown>);
  }
  const detail = top.detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    inspectRecord(detail as Record<string, unknown>);
  }
  return signals;
}

// #2101 / #19 guard helpers: a 400 caused by context overflow, prefill memory guard,
// or parameter validation is NOT body-specific — different combo targets have different
// context windows, memory budgets, and output limits, so the request should fall through
// to the next target instead of being short-circuited.
export function isContextOverflow400(errorText: string, errorBody?: ComboErrorBody): boolean {
  const text = String(errorText || "");
  if (
    /\bcontext.*(?:length_exceeded|too long|overflow|exceeded|window|limit)\b/i.test(text) ||
    /exceeds.*context/i.test(text) ||
    /your input exceeds/i.test(text) ||
    // Reuse accountFallback.ts's CONTEXT_OVERFLOW_PATTERNS (single source of truth)
    // so wording like Kimi's "exceeded model token limit" (#6637) or oMLX's
    // "prefill memory guard" / "prefill_memory_exceeded" (#19) is recognized.
    CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(text))
  ) {
    return true;
  }
  if (errorBody) {
    return collectStructuredErrorSignals(errorBody).some((signal) => {
      const lower = signal.toLowerCase();
      return (
        STRUCTURED_OVERFLOW_CODES.has(lower) ||
        /\bcontext.*(?:length_exceeded|too long|overflow|exceeded|window|limit)\b/i.test(signal) ||
        CONTEXT_OVERFLOW_PATTERNS.some((p) => p.test(signal))
      );
    });
  }
  return false;
}

export function isParamValidation400(errorText: string): boolean {
  const text = String(errorText || "");
  return (
    /\bmax_tokens\b.*(?:illegal|must|range|invalid)/i.test(text) ||
    /\bparameter is illegal\b/i.test(text) ||
    /\bis illegal.*range\b/i.test(text)
  );
}

export function isBodySpecific400(
  errorText: string,
  fallbackShouldFallback: boolean,
  errorBody?: ComboErrorBody
): boolean {
  if (!fallbackShouldFallback) return false;
  if (isContextOverflow400(errorText, errorBody) || isParamValidation400(errorText)) {
    return false;
  }
  const lower = String(errorText || "").toLowerCase();
  return (
    lower.includes("context") ||
    lower.includes("prompt") ||
    lower.includes("token") ||
    lower.includes("malformed") ||
    lower.includes("invalid") ||
    lower.includes("bad request")
  );
}

export async function extractComboErrorFromResponse(response: Response): Promise<{
  errorText: string;
  errorBody: ComboErrorBody;
  structuredError?: { code?: string; type?: string };
}> {
  let errorText = response.statusText || "";
  let errorBody: ComboErrorBody = null;
  try {
    const cloned = response.clone();
    try {
      const text = await cloned.text();
      if (text) {
        errorText = text.substring(0, 500);
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          errorBody = parsed as ComboErrorBody;
          const parsedError = errorBody?.error;
          const parsedDetail = (errorBody as Record<string, unknown>)?.detail;
          const detailMessage =
            typeof parsedDetail === "string"
              ? parsedDetail
              : parsedDetail &&
                  typeof parsedDetail === "object" &&
                  !Array.isArray(parsedDetail) &&
                  typeof (parsedDetail as Record<string, unknown>).message === "string"
                ? ((parsedDetail as Record<string, unknown>).message as string)
                : null;
          errorText =
            (typeof parsedError === "object" && parsedError?.message) ||
            (typeof parsedError === "string" ? parsedError : null) ||
            errorBody?.message ||
            detailMessage ||
            errorText;
        }
      }
    } catch {
      /* Clone read or JSON parse failed — keep raw/statusText errorText */
    }
  } catch {
    /* Clone failed */
  }

  if (typeof errorText !== "string") {
    try {
      errorText = JSON.stringify(errorText);
    } catch {
      errorText = String(errorText);
    }
  }

  const rawError =
    errorBody?.error && typeof errorBody.error === "object"
      ? (errorBody.error as Record<string, unknown>)
      : null;
  const topRecord =
    errorBody && typeof errorBody === "object" ? (errorBody as Record<string, unknown>) : null;
  const rawCode = rawError?.code ?? rawError?.omlx_code ?? topRecord?.omlx_code ?? topRecord?.code;
  const rawType =
    rawError?.type ?? rawError?.error_type ?? topRecord?.error_type ?? topRecord?.type;
  const structuredError =
    (rawCode !== undefined && rawCode !== null) || (rawType !== undefined && rawType !== null)
      ? {
          code: rawCode !== undefined && rawCode !== null ? String(rawCode) : undefined,
          type: rawType !== undefined && rawType !== null ? String(rawType) : undefined,
        }
      : undefined;

  return { errorText, errorBody, structuredError };
}

export interface PinnedFailureDecision {
  shouldFallback: boolean;
  /** True when the pinned target should be skipped in the fallthrough loop to avoid immediately retrying the same failing prompt on it. */
  skipPinnedTarget: boolean;
  status: number;
  reason: string;
}

export async function evaluatePinnedFailure(
  pinnedResult: Response,
  pinnedModel: string,
  profile: ProviderProfile | null = null
): Promise<PinnedFailureDecision> {
  const status = pinnedResult.status || 500;

  if (PINNED_RETRYABLE_STATUSES.has(status)) {
    return {
      shouldFallback: true,
      skipPinnedTarget: false,
      status,
      reason: `transient_${status}`,
    };
  }

  if (status !== 400) {
    return {
      shouldFallback: false,
      skipPinnedTarget: false,
      status,
      reason: `non_retryable_${status}`,
    };
  }

  const { errorText, errorBody, structuredError } =
    await extractComboErrorFromResponse(pinnedResult);

  if (isParamValidation400(errorText)) {
    return {
      shouldFallback: true,
      skipPinnedTarget: true,
      status,
      reason: "param_validation",
    };
  }

  if (isContextOverflow400(errorText, errorBody)) {
    return {
      shouldFallback: true,
      skipPinnedTarget: true,
      status,
      reason: "context_overflow",
    };
  }

  const parsedModel = parseModel(pinnedModel);
  const provider = parsedModel.provider || parsedModel.providerAlias || null;
  const rawModel = parsedModel.model || pinnedModel;
  const fallbackResult = checkFallbackError(
    status,
    errorText,
    0,
    rawModel,
    provider,
    pinnedResult.headers,
    profile,
    structuredError
  );

  if (
    fallbackResult.shouldFallback &&
    !isBodySpecific400(errorText, fallbackResult.shouldFallback, errorBody)
  ) {
    return {
      shouldFallback: true,
      skipPinnedTarget: true,
      status,
      reason: fallbackResult.reason || "fallback_eligible_400",
    };
  }

  return {
    shouldFallback: false,
    skipPinnedTarget: false,
    status,
    reason: "non_fallbackable_400",
  };
}
