import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { clientRpcRequiredScopes } from "./clientRpcPermissions.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "checkpoint.rollback.fail",
          commandId: "forged-rollback-failure",
          threadId: "thread-1",
          requestId: "rollback-1",
          message: "Forged failure.",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decode({
          type: "checkpoint.rollback",
          commandId: "rollback-1",
          threadId: "thread-1",
          scopeId: "scope-1",
          checkpointId: "checkpoint-1",
        }),
      ),
    ).toBe(true);
  });

  it("lets the server pick a new worktree's folder", () => {
    const createWorktree = WsRpcGroup.requests.get(WS_METHODS.vcsCreateWorktree);
    if (createWorktree === undefined) throw new Error("vcs.createWorktree is not registered");
    const decode = Schema.decodeUnknownExit(createWorktree.payloadSchema);
    const request = { cwd: "/repo", refName: "main", newRefName: "feature/x" };

    expect(Exit.isSuccess(decode({ ...request, path: null }))).toBe(true);
    expect(Exit.isFailure(decode({ ...request, path: "/repo/.git/hooks" }))).toBe(true);
  });

  it("registers server.getMagpieUsage with valid day windows and diagnostics permissions matching server.getUsageSummary", () => {
    const getMagpieUsage = WsRpcGroup.requests.get(WS_METHODS.serverGetMagpieUsage);
    if (getMagpieUsage === undefined) throw new Error("server.getMagpieUsage is not registered");
    const decodeInput = Schema.decodeUnknownExit(getMagpieUsage.payloadSchema);
    const decodeOutput = Schema.decodeUnknownExit(getMagpieUsage.successSchema);

    for (const days of [7, 30, 90, null]) {
      expect(Exit.isSuccess(decodeInput({ days }))).toBe(true);
    }
    for (const days of [1, 14, "all"]) {
      expect(Exit.isFailure(decodeInput({ days }))).toBe(true);
    }

    expect(
      Exit.isSuccess(
        decodeOutput({
          available: false,
          computers: [],
          agents: [],
          models: [],
          quotas: [],
          totals: {
            calls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          updatedAt: "2026-11-30T00:00:00.000Z",
        }),
      ),
    ).toBe(true);

    expect(
      Exit.isSuccess(
        decodeOutput({
          available: true,
          computers: [
            {
              computerId: "comp-1",
              name: "Local",
              isLocal: true,
              calls: 2,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              estimatedCostUsd: 0.001,
              unpricedModels: ["custom-model"],
            },
          ],
          agents: [],
          models: [
            {
              model: "custom-model",
              calls: 1,
              inputTokens: 50,
              outputTokens: 25,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              unpricedModels: ["custom-model"],
            },
          ],
          quotas: [],
          totals: {
            calls: 2,
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estimatedCostUsd: 0.001,
            unpricedModels: ["custom-model"],
          },
          updatedAt: "2026-11-30T00:00:00.000Z",
        }),
      ),
    ).toBe(true);

    expect(clientRpcRequiredScopes(WS_METHODS.serverGetMagpieUsage, { days: 7 })).toEqual(
      clientRpcRequiredScopes(WS_METHODS.serverGetUsageSummary, {}),
    );
  });
});
