import { describe, expect, it } from "vite-plus/test";

import { resolveSignInProps } from "./authRedirect";

describe("resolveSignInProps", () => {
  it("removes a sign-in callback pathname and callback params while preserving the desktop route", () => {
    expect(
      resolveSignInProps(
        "cobyte://app/auth/virtual/sign-up?auth_status=complete#/settings/connections",
        true,
      ),
    ).toEqual({
      forceRedirectUrl: "cobyte://app/#/settings/connections",
      signUpForceRedirectUrl: "cobyte://app/#/settings/connections",
    });
  });
});
