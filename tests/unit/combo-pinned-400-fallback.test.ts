/**
 * Issue #19 — Pinned context-cache model must fall through to remaining combo
 * targets on failover-eligible HTTP 400 errors (e.g. oMLX prefill memory guard /
 * `prefill_memory_exceeded`, `context_overflow`, context/token limit exceeded,
 * per-model parameter validation), while returning truly non-fallbackable client
 * 400 errors immediately without trying other targets.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-combo-pin-400-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "combo-pin-400-test-secret";

const { handleComboChat, evaluatePinnedFailure, isContextOverflow400 } =
  await import("../../open-sse/services/combo.ts");
const { clearSessions } = await import("../../open-sse/services/sessionManager.ts");
const handoffDb = await import("../../src/lib/db/contextHandoffs.ts");
const core = await import("../../src/lib/db/core.ts");

function createLog() {
  const entries: Array<{ level: string; tag: unknown; msg: unknown }> = [];
  return {
    info: (tag: unknown, msg: unknown) => entries.push({ level: "info", tag, msg }),
    warn: (tag: unknown, msg: unknown) => entries.push({ level: "warn", tag, msg }),
    error: (tag: unknown, msg: unknown) => entries.push({ level: "error", tag, msg }),
    debug: (tag: unknown, msg: unknown) => entries.push({ level: "debug", tag, msg }),
    entries,
  };
}

function okResponse(content = "fallback ok") {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function jsonErrorResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function seedActiveConnection(id: string, provider: string) {
  const db = core.getDbInstance();
  db.prepare(
    `INSERT OR REPLACE INTO provider_connections
      (id, provider, auth_type, name, is_active, test_status, created_at, updated_at)
     VALUES (?, ?, 'api_key', ?, 1, 'active', datetime('now'), datetime('now'))`
  ).run(id, provider, id);
}

async function cleanupTestDataDir() {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      core.resetDbInstance();
      fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  if (lastError) throw lastError;
}

test.beforeEach(async () => {
  clearSessions();
  await cleanupTestDataDir();
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(async () => {
  clearSessions();
  if (ORIGINAL_DATA_DIR === undefined) {
    delete process.env.DATA_DIR;
  } else {
    process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  }
  await cleanupTestDataDir();
});

// ─── Pure classifier unit tests ──────────────────────────────────────────────

test("isContextOverflow400 recognizes oMLX prefill memory guard text and structured codes", () => {
  assert.equal(
    isContextOverflow400("Prompt rejected by oMLX prefill memory guard (estimated 48GB > 32GB)"),
    true
  );
  assert.equal(isContextOverflow400("prefill_memory_exceeded"), true);
  assert.equal(
    isContextOverflow400("Request cannot be processed on this device", {
      error: {
        message: "Request cannot be processed on this device",
        omlx_code: "prefill_memory_exceeded",
      },
    }),
    true
  );
  assert.equal(
    isContextOverflow400("Prompt too large for local device", {
      error_type: "context_overflow",
    }),
    true
  );
  assert.equal(
    isContextOverflow400("Request rejected", {
      detail: { message: "Request rejected", omlx_code: "prefill_memory_exceeded" },
    }),
    true
  );
  assert.equal(
    isContextOverflow400("Invalid JSON: unexpected token at position 12", {
      error: { type: "invalid_request_error", message: "Invalid JSON: unexpected token" },
    }),
    false
  );
});

test("evaluatePinnedFailure classifies failover-eligible vs non-fallbackable 400s and keeps body unread", async () => {
  const omlxRes = jsonErrorResponse(400, {
    error: {
      message: "oMLX prefill memory guard rejected prompt",
      omlx_code: "prefill_memory_exceeded",
      type: "context_overflow",
    },
  });
  const omlxDecision = await evaluatePinnedFailure(omlxRes, "mlx237/Qwen4-35B-A3B-oQ4e-mtp");
  assert.deepEqual(omlxDecision, {
    shouldFallback: true,
    skipPinnedTarget: true,
    status: 400,
    reason: "context_overflow",
  });
  assert.equal(omlxRes.bodyUsed, false, "original response body must remain unread");

  const tokenLimitRes = jsonErrorResponse(400, {
    error: {
      message:
        "Invalid request: Your request exceeded model token limit: 262144 (requested: 308458)",
    },
  });
  const tokenLimitDecision = await evaluatePinnedFailure(tokenLimitRes, "kimi/kimi-k2.5");
  assert.equal(tokenLimitDecision.shouldFallback, true);
  assert.equal(tokenLimitDecision.skipPinnedTarget, true);
  assert.equal(tokenLimitDecision.reason, "context_overflow");

  const paramRes = jsonErrorResponse(400, {
    error: { message: "The max_tokens parameter is illegal: allowed [1, 131072]" },
  });
  const paramDecision = await evaluatePinnedFailure(paramRes, "openai/gpt-4o");
  assert.equal(paramDecision.shouldFallback, true);
  assert.equal(paramDecision.skipPinnedTarget, true);
  assert.equal(paramDecision.reason, "param_validation");

  const modelDeniedRes = jsonErrorResponse(400, {
    error: { message: "requested model is not supported" },
  });
  const modelDeniedDecision = await evaluatePinnedFailure(modelDeniedRes, "openai/gpt-4o");
  assert.equal(modelDeniedDecision.shouldFallback, true);
  assert.equal(modelDeniedDecision.skipPinnedTarget, true);

  const malformedBodyRes = jsonErrorResponse(400, {
    detail: "Invalid message format: the request body is malformed.",
  });
  const malformedDecision = await evaluatePinnedFailure(malformedBodyRes, "mlx237/Qwen4-35B");
  assert.equal(malformedDecision.shouldFallback, false);
  assert.equal(malformedBodyRes.bodyUsed, false, "returned 400 response body must stay readable");

  const invalidJsonRes = jsonErrorResponse(400, {
    error: { message: "Invalid JSON: unexpected token at position 12" },
  });
  const invalidJsonDecision = await evaluatePinnedFailure(invalidJsonRes, "mlx237/Qwen4-35B");
  assert.equal(invalidJsonDecision.shouldFallback, false);
  assert.equal(invalidJsonRes.bodyUsed, false);

  const badCredRes = jsonErrorResponse(400, {
    error: { message: "Invalid API key for model Qwen4-35B" },
  });
  assert.equal((await evaluatePinnedFailure(badCredRes, "mlx237/Qwen4-35B")).shouldFallback, false);

  const abort499 = jsonErrorResponse(499, { error: { message: "Client disconnected" } });
  assert.equal((await evaluatePinnedFailure(abort499, "mlx237/Qwen4-35B")).shouldFallback, false);

  const transient503 = jsonErrorResponse(503, { error: { message: "Service unavailable" } });
  const transientDecision = await evaluatePinnedFailure(transient503, "mlx237/Qwen4-35B");
  assert.equal(transientDecision.shouldFallback, true);
  assert.equal(transientDecision.skipPinnedTarget, false);
});

// ─── End-to-end handleComboChat pinned 400 tests ─────────────────────────────

test("pinned oMLX prefill_memory_exceeded 400 drops pin, skips failed target, and falls back in nested combo (#19)", async () => {
  const sessionId = "sess-issue-19-nested";
  const pinnedModel = "mlx237/Qwen4-35B-A3B-oQ4e-mtp";
  const fallbackModel = "nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017";
  const blockedSubModel = "codex/gpt-5.3-codex";

  seedActiveConnection("conn-mlx237", "mlx237");
  seedActiveConnection("conn-nebius", "nebius");
  handoffDb.recordSessionModelUsage(sessionId, "combo/fast", pinnedModel, "mlx237");

  const comboFast = {
    name: "combo/fast",
    strategy: "priority",
    context_cache_protection: true,
    models: ["sub/fast", "local/fast", "zdr/fast"],
    config: { maxRetries: 0 },
  };
  const allCombos = [
    comboFast,
    { name: "sub/fast", strategy: "priority", models: [blockedSubModel] },
    { name: "local/fast", strategy: "priority", models: [pinnedModel] },
    { name: "zdr/fast", strategy: "priority", models: [fallbackModel] },
  ];

  const calls: Array<{ modelStr: string; bodyModel: unknown; modelPinned?: boolean }> = [];
  const result = await handleComboChat({
    body: {
      model: "combo/fast",
      messages: [{ role: "user", content: "Large CI review diff..." }],
    },
    combo: comboFast,
    allCombos,
    isModelAvailable: async (modelStr) => modelStr !== blockedSubModel,
    handleSingleModel: async (reqBody, modelStr, target) => {
      calls.push({
        modelStr,
        bodyModel: reqBody.model,
        modelPinned: target && "modelPinned" in target ? target.modelPinned : undefined,
      });
      if (modelStr === pinnedModel) {
        return jsonErrorResponse(400, {
          error: {
            message: "Prompt rejected by oMLX prefill memory guard",
            omlx_code: "prefill_memory_exceeded",
          },
          error_type: "context_overflow",
        });
      }
      return okResponse("served by nebius");
    },
    log: createLog(),
    settings: null,
    relayOptions: { sessionId },
  });

  assert.equal(result.status, 200, "combo must fall back to zdr/fast and return 200");
  const payload = (await result.json()) as { choices: Array<{ message: { content: string } }> };
  assert.equal(payload.choices[0].message.content, "served by nebius");

  // Pinned model tried once, NOT retried in the fallthrough loop, then nebius succeeded.
  assert.deepEqual(
    calls.map((c) => c.modelStr),
    [pinnedModel, fallbackModel],
    "failed pinned target must be skipped on fallthrough"
  );
  assert.equal(calls[0].modelPinned, true);
  assert.equal(calls[0].bodyModel, pinnedModel);
  assert.equal(
    calls[1].bodyModel,
    "combo/fast",
    "fallback target must receive restored body.model instead of the dropped pin"
  );
  assert.equal(
    handoffDb.getLastSessionModel(sessionId, "combo/fast"),
    fallbackModel,
    "session pin should update to the succeeding fallback model"
  );
});

test("pinned context_overflow 400 falls back cleanly in nested execute mode without retrying pinned model", async () => {
  const sessionId = "sess-issue-19-execute";
  const pinnedModel = "mlx237/Qwen4-35B-A3B-oQ4e-mtp";
  const fallbackModel = "nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017";

  seedActiveConnection("conn-mlx237-exec", "mlx237");
  seedActiveConnection("conn-nebius-exec", "nebius");
  handoffDb.recordSessionModelUsage(sessionId, "combo/fast-exec", pinnedModel, "mlx237");

  const comboFast = {
    name: "combo/fast-exec",
    strategy: "priority",
    context_cache_protection: true,
    models: [
      { kind: "combo-ref", comboName: "local/fast-exec" },
      { kind: "combo-ref", comboName: "zdr/fast-exec" },
    ],
    config: { maxRetries: 0, nestedComboMode: "execute" },
  };
  const allCombos = [
    comboFast,
    { name: "local/fast-exec", strategy: "priority", models: [pinnedModel] },
    { name: "zdr/fast-exec", strategy: "priority", models: [fallbackModel] },
  ];

  const calls: string[] = [];
  const result = await handleComboChat({
    body: {
      model: "combo/fast-exec",
      messages: [{ role: "user", content: "Long prompt" }],
    },
    combo: comboFast,
    allCombos,
    isModelAvailable: async () => true,
    handleSingleModel: async (_reqBody, modelStr) => {
      calls.push(modelStr);
      if (modelStr === pinnedModel) {
        return jsonErrorResponse(400, {
          error: { message: "Request rejected", omlx_code: "prefill_memory_exceeded" },
        });
      }
      return okResponse("served in execute mode");
    },
    log: createLog(),
    settings: null,
    relayOptions: { sessionId },
  });

  assert.equal(result.status, 200);
  assert.deepEqual(calls, [pinnedModel, fallbackModel]);
});

test("pinned prefill_memory_exceeded 400 falls back in round-robin combo without retrying pinned target", async () => {
  const sessionId = "sess-issue-19-rr";
  const pinnedModel = "mlx237/Qwen4-35B-A3B-oQ4e-mtp";
  const fallbackModel = "nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017";

  seedActiveConnection("conn-mlx237-rr", "mlx237");
  seedActiveConnection("conn-nebius-rr", "nebius");
  handoffDb.recordSessionModelUsage(sessionId, "rr-fast", pinnedModel, "mlx237");

  const calls: string[] = [];
  const result = await handleComboChat({
    body: {
      model: "rr-fast",
      messages: [{ role: "user", content: "Long prompt for round-robin" }],
    },
    combo: {
      name: "rr-fast",
      strategy: "round-robin",
      context_cache_protection: true,
      models: [pinnedModel, fallbackModel],
      config: { maxRetries: 0 },
    },
    allCombos: null,
    isModelAvailable: async () => true,
    handleSingleModel: async (_reqBody, modelStr) => {
      calls.push(modelStr);
      if (modelStr === pinnedModel) {
        return jsonErrorResponse(400, {
          error: { message: "This model's maximum context length is 32768 tokens" },
        });
      }
      return okResponse("rr fallback ok");
    },
    log: createLog(),
    settings: null,
    relayOptions: { sessionId },
  });

  assert.equal(result.status, 200);
  assert.deepEqual(calls, [pinnedModel, fallbackModel]);
});

test("pinned overflow 400 preserves the original 400 response when no other target is available", async () => {
  const sessionId = "sess-issue-19-only";
  const pinnedModel = "mlx237/Qwen4-35B-A3B-oQ4e-mtp";
  const unavailableModel = "nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017";

  seedActiveConnection("conn-mlx237-only", "mlx237");
  handoffDb.recordSessionModelUsage(sessionId, "combo-only-available", pinnedModel, "mlx237");

  const calls: string[] = [];
  const result = await handleComboChat({
    body: {
      model: "combo-only-available",
      messages: [{ role: "user", content: "Prompt too big for mlx237" }],
    },
    combo: {
      name: "combo-only-available",
      strategy: "priority",
      context_cache_protection: true,
      models: [pinnedModel, unavailableModel],
      config: { maxRetries: 0 },
    },
    allCombos: null,
    isModelAvailable: async (modelStr) => modelStr !== unavailableModel,
    handleSingleModel: async (_reqBody, modelStr) => {
      calls.push(modelStr);
      return jsonErrorResponse(400, {
        error: {
          message: "oMLX prefill memory guard triggered",
          omlx_code: "prefill_memory_exceeded",
        },
      });
    },
    log: createLog(),
    settings: null,
    relayOptions: { sessionId },
  });

  assert.equal(result.status, 400, "must preserve the real 400 instead of returning 503/404");
  const body = (await result.json()) as { error: { omlx_code: string } };
  assert.equal(body.error.omlx_code, "prefill_memory_exceeded");
  assert.deepEqual(calls, [pinnedModel], "must not retry the failed pinned model");
});

test("pinned non-fallbackable 400 (malformed request / invalid schema) returns 400 directly without trying fallback targets", async () => {
  const sessionId = "sess-issue-19-nonfallback";
  const pinnedModel = "mlx237/Qwen4-35B-A3B-oQ4e-mtp";
  const fallbackModel = "nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017";

  seedActiveConnection("conn-mlx237-nf", "mlx237");
  seedActiveConnection("conn-nebius-nf", "nebius");
  handoffDb.recordSessionModelUsage(sessionId, "combo-nf", pinnedModel, "mlx237");

  for (const errorBody of [
    { detail: "Invalid message format: the request body is malformed." },
    { error: { message: "Invalid JSON: unexpected token at position 12" } },
    { error: { message: "Bad request: missing required field 'messages'" } },
  ]) {
    const calls: string[] = [];
    const result = await handleComboChat({
      body: {
        model: "combo-nf",
        messages: [{ role: "user", content: "bad payload" }],
      },
      combo: {
        name: "combo-nf",
        strategy: "priority",
        context_cache_protection: true,
        models: [pinnedModel, fallbackModel],
        config: { maxRetries: 0 },
      },
      allCombos: null,
      isModelAvailable: async () => true,
      handleSingleModel: async (_reqBody, modelStr) => {
        calls.push(modelStr);
        if (modelStr === pinnedModel) {
          return jsonErrorResponse(400, errorBody);
        }
        return okResponse("should not be reached");
      },
      log: createLog(),
      settings: null,
      relayOptions: { sessionId },
    });

    assert.equal(result.status, 400, "non-fallbackable 400 must return immediately");
    assert.deepEqual(
      calls,
      [pinnedModel],
      `fallback target must not be called for ${JSON.stringify(errorBody)}`
    );
    const parsed = await result.json();
    assert.deepEqual(parsed, errorBody, "returned 400 body must remain intact and readable");
  }
});
