import { describe, expect, it } from "vite-plus/test";

import {
  IdentityPublishableKeyFrontendApiError,
  identityFrontendApiHostnameFromPublishableKey,
  identityFrontendApiUrlFromPublishableKey,
} from "./relayAuth.ts";

const identityPublishableKey = (hostname: string): string => `pk_test_${btoa(`${hostname}$`)}`;

const captureError = (run: () => unknown): unknown => {
  try {
    run();
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected operation to throw");
};

describe("Clerk relay auth", () => {
  it("derives a custom Frontend API hostname from a identity publishable key", () => {
    expect(
      identityFrontendApiHostnameFromPublishableKey(
        identityPublishableKey("clerk.cobyte.didyou.eat"),
      ),
    ).toBe("clerk.cobyte.didyou.eat");
    expect(
      identityFrontendApiUrlFromPublishableKey(identityPublishableKey("clerk.cobyte.didyou.eat")),
    ).toBe("https://clerk.cobyte.didyou.eat");
  });

  it("reports semantic frontend API failures without inventing a cause", () => {
    const emptyError = captureError(() => identityFrontendApiUrlFromPublishableKey("pk_test_"));
    const pathFrontendApi = "clerk.cobyte.didyou.eat/path";
    const pathError = captureError(() =>
      identityFrontendApiUrlFromPublishableKey(identityPublishableKey(pathFrontendApi)),
    );

    expect(emptyError).toBeInstanceOf(IdentityPublishableKeyFrontendApiError);
    expect(emptyError).toMatchObject({
      keyPrefix: "pk_test",
      frontendApi: "",
      reason: "empty",
    });
    expect((emptyError as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(pathError).toBeInstanceOf(IdentityPublishableKeyFrontendApiError);
    expect(pathError).toMatchObject({
      keyPrefix: "pk_test",
      frontendApi: pathFrontendApi,
      reason: "contains-path",
    });
    expect((pathError as Error & { cause?: unknown }).cause).toBeUndefined();
  });
});
