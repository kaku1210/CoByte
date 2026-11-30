import { makeSecretProviderDefinitionRegistry } from "@cobyte/secret-provider-core/shared/definition";
import * as OnePassword from "@cobyte/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
