import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const COBYTE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../../../assets/dev/cobyte-dev-ios-1024.png")
    : appVariant === "preview"
      ? require("../../../../assets/nightly/cobyte-nightly-ios-1024.png")
      : require("../../../../assets/prod/cobyte-prod-ios-1024.png");
