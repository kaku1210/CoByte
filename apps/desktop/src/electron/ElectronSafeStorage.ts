import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import * as HostProcess from "@cobyte/shared/HostProcess";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

const internalTokenPrefix = "safeStorage:v1:";
const internalPlaintextTokenPattern = /^[A-Za-z0-9._~+/-]+=*$/;
export const InternalDeviceTokenCiphertext = Schema.String.check(
  Schema.isPattern(/^safeStorage:v1:[A-Za-z0-9+/]+={0,2}$/),
).pipe(Schema.brand("InternalDeviceTokenCiphertext"));
export type InternalDeviceTokenCiphertext = typeof InternalDeviceTokenCiphertext.Type;

const decodeInternalDeviceTokenCiphertextSync = Schema.decodeSync(InternalDeviceTokenCiphertext);

/** Reject blank or non-bearer tokens before encryption or header emission. */
export function validatePlaintextInternalDeviceToken(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length === 0 || !internalPlaintextTokenPattern.test(trimmed)) {
    throw new Error("Internal device token is empty or contains unsupported characters.");
  }
  return trimmed;
}

export function encodeInternalDeviceTokenCiphertext(
  encrypted: Uint8Array,
): InternalDeviceTokenCiphertext {
  return decodeInternalDeviceTokenCiphertextSync(
    `${internalTokenPrefix}${Buffer.from(encrypted).toString("base64")}`,
  );
}

export function decodeInternalDeviceTokenPayload(
  ciphertext: InternalDeviceTokenCiphertext,
): Buffer {
  return Buffer.from(ciphertext.slice(internalTokenPrefix.length), "base64");
}

/** Rejects unprotected Linux basic_text storage so device tokens never land on disk in plaintext. */
export function isInternalTokenEncryptionAvailable(
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): boolean {
  try {
    if (!Electron.safeStorage.isEncryptionAvailable()) {
      return false;
    }
    if (
      platform === "linux" &&
      Electron.safeStorage.getSelectedStorageBackend?.() === "basic_text"
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Encrypts an Internal relay bearer token with OS keychain storage; never falls back to plaintext. */
export function encryptInternalDeviceToken(
  plaintext: string,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): InternalDeviceTokenCiphertext {
  const validated = validatePlaintextInternalDeviceToken(plaintext);
  if (!isInternalTokenEncryptionAvailable(platform)) {
    throw new Error(
      "OS keychain encryption is unavailable on this machine; cannot store Internal device credentials safely.",
    );
  }
  const encrypted = Electron.safeStorage.encryptString(validated);
  return encodeInternalDeviceTokenCiphertext(encrypted);
}

/** A failed keychain lookup or an unprotected Linux backend requires device registration. */
export function decryptInternalDeviceToken(
  ciphertext: InternalDeviceTokenCiphertext,
  platform: NodeJS.Platform = HostProcess.Platform.defaultValue(),
): string | undefined {
  try {
    if (!isInternalTokenEncryptionAvailable(platform)) {
      return undefined;
    }
    const value = Electron.safeStorage.decryptString(decodeInternalDeviceTokenPayload(ciphertext));
    if (internalPlaintextTokenPattern.test(value)) return value;
  } catch {
    // Report the same registration error for unreadable ciphertext without including its contents.
  }
  return undefined;
}

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@cobyte/desktop/electron/ElectronSafeStorage") {}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  return ElectronSafeStorage.of({
    isEncryptionAvailable: Effect.try({
      try: () => Electron.safeStorage.isEncryptionAvailable(),
      catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
    }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      return Effect.try({
        try: () => Electron.safeStorage.encryptString(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value) {
      return Effect.try({
        try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
      });
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
