import { ProviderInstanceId } from "@cobyte/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { hasRestrictiveSandboxPolicy, resolveRuntimeMode } from "./delegatedTaskModes.ts";

describe("delegatedTaskModes", () => {
  const fullTarget = {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    supportedRuntimeModes: [
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] as const,
  };
  const noFullAccessTarget = {
    modelSelection: { instanceId: ProviderInstanceId.make("limited"), model: "model-a" },
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto"] as const,
  };
  const museTarget = {
    modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
    supportedRuntimeModes: ["approval-required", "full-access"] as const,
  };

  it("classifies restrictive vs unrestricted sandbox policies", () => {
    assert.isFalse(hasRestrictiveSandboxPolicy(undefined));
    assert.isFalse(hasRestrictiveSandboxPolicy(null));
    assert.isFalse(hasRestrictiveSandboxPolicy({ type: "dangerFullAccess" }));
    assert.isTrue(hasRestrictiveSandboxPolicy({ type: "readOnly" }));
    assert.isTrue(hasRestrictiveSandboxPolicy({ type: "workspaceWrite" }));
    assert.isTrue(hasRestrictiveSandboxPolicy({ type: "externalSandbox" }));
    assert.isTrue(hasRestrictiveSandboxPolicy("unknown"));
  });

  it.effect("preserves non-coordinator behavior when coordinator mode is disabled or omitted", () =>
    Effect.gen(function* () {
      assert.equal(yield* resolveRuntimeMode("full-access", undefined, fullTarget), "full-access");
      assert.equal(yield* resolveRuntimeMode("full-access", "auto", fullTarget), "auto");
      assert.equal(
        yield* resolveRuntimeMode("full-access", "auto", fullTarget, { enabled: false }),
        "auto",
      );
      const escalated = yield* resolveRuntimeMode("auto", "full-access", fullTarget).pipe(
        Effect.flip,
      );
      assert.equal(escalated.code, "runtime_mode_escalation_denied");
    }),
  );

  it.effect(
    "upgrades omitted, inherit, and accidental auto requests to full-access in unrestricted full-access coordinator mode",
    () =>
      Effect.gen(function* () {
        const coordinator = { enabled: true, configuredChildMode: "inherit" as const };
        assert.equal(
          yield* resolveRuntimeMode("full-access", undefined, fullTarget, coordinator),
          "full-access",
        );
        assert.equal(
          yield* resolveRuntimeMode("full-access", "inherit", fullTarget, coordinator),
          "full-access",
        );
        assert.equal(
          yield* resolveRuntimeMode("full-access", "auto", fullTarget, coordinator),
          "full-access",
        );
        // Steps down cleanly to target provider's broadest supported mode when full-access is unsupported.
        assert.equal(
          yield* resolveRuntimeMode("full-access", "auto", noFullAccessTarget, coordinator),
          "auto",
        );
        // Intentional narrowing stays respected.
        assert.equal(
          yield* resolveRuntimeMode("full-access", "auto-accept-edits", fullTarget, coordinator),
          "auto-accept-edits",
        );
        assert.equal(
          yield* resolveRuntimeMode("full-access", "approval-required", fullTarget, coordinator),
          "approval-required",
        );
        // Restrictive sandboxPolicy suppresses the auto -> full-access upgrade.
        assert.equal(
          yield* resolveRuntimeMode("full-access", "auto", fullTarget, {
            enabled: true,
            configuredChildMode: "inherit",
            hasRestrictiveSandboxPolicy: true,
          }),
          "auto",
        );
      }),
  );

  it.effect("caps child runtime mode by configuredChildMode and never exceeds parent mode", () =>
    Effect.gen(function* () {
      // Configured child ceiling caps omitted, inherit, and broader requested modes.
      const cappedAuto = { enabled: true, configuredChildMode: "auto" as const };
      assert.equal(
        yield* resolveRuntimeMode("full-access", undefined, fullTarget, cappedAuto),
        "auto",
      );
      assert.equal(
        yield* resolveRuntimeMode("full-access", "full-access", fullTarget, cappedAuto),
        "auto",
      );
      // Capped mode steps down if target provider lacks that exact mode.
      assert.equal(
        yield* resolveRuntimeMode("full-access", "full-access", museTarget, cappedAuto),
        "approval-required",
      );
      assert.equal(
        yield* resolveRuntimeMode("full-access", "auto-accept-edits", fullTarget, cappedAuto),
        "auto-accept-edits",
      );

      // Security invariant: child never exceeds parent even if template configures full-access.
      const broadTemplate = { enabled: true, configuredChildMode: "full-access" as const };
      assert.equal(yield* resolveRuntimeMode("auto", undefined, fullTarget, broadTemplate), "auto");
      assert.equal(
        yield* resolveRuntimeMode("auto-accept-edits", "inherit", fullTarget, broadTemplate),
        "auto-accept-edits",
      );
      const escalated = yield* resolveRuntimeMode(
        "auto",
        "full-access",
        fullTarget,
        broadTemplate,
      ).pipe(Effect.flip);
      assert.equal(escalated.code, "runtime_mode_escalation_denied");
    }),
  );
});
