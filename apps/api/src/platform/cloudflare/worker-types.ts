import type { ApiCommandMessage } from "../../modules/api-command/application/api-command-message";
import type { PersonalAccessTokenCaller } from "../../modules/auth/application/personal-access-token.service";

interface ApiCommandQueueBinding {
  API_COMMAND_QUEUE: Queue<ApiCommandMessage>;
}

interface OptionalLocalProviderFetchProxyBindings {
  MOSOO_PROVIDER_FETCH_PROXY_TOKEN?: string;
  MOSOO_PROVIDER_FETCH_PROXY_URL?: string;
}

interface OptionalRuntimeBindings {
  MOSOO_RUNTIME_CONTROL_ORIGIN?: string;
  MOSOO_RUNTIME_ALL_PROXY?: string;
  MOSOO_RUNTIME_HTTP_PROXY?: string;
  MOSOO_RUNTIME_HTTPS_PROXY?: string;
  MOSOO_RUNTIME_NO_PROXY?: string;
  // Secrets read by @cloudflare/sandbox backups; mirrored here so the limited
  // network policy can allowlist the R2 endpoint the container will curl.
  BACKUP_BUCKET_ENDPOINT?: string;
  CLOUDFLARE_R2_ACCOUNT_ID?: string;
}

interface OptionalProductAnalyticsBindings {
  POSTHOG_PROJECT_KEY?: string;
}

interface OptionalSkillsShBindings {
  SKILLS_SH_API_TOKEN?: string;
}

interface OptionalDevelopmentAuthBindings {
  // "true" forces the @mosoo.ai development login backdoor on beyond a
  // loopback origin. The self-host stack renders it from MOSOO_DEV_BACKDOOR
  // in docker/.env. Development/PoC only — never set on a reachable deploy.
  MOSOO_DEV_BACKDOOR?: string;
}

interface OptionalVendorProbeBindings {
  // "true" relaxes model-provider base-URL validation: http:// + local/private
  // hosts become probeable (LAN Ollama/vLLM gateways). The self-host stack
  // renders it from MOSOO_VENDOR_PROBE_RELAXED in docker/.env. Accepted SSRF
  // trade-off on trusted networks only; Cloudflare deploys never set it.
  MOSOO_VENDOR_PROBE_RELAXED?: string;
}

interface OptionalRuntimeSubjectPlatformBindings {
  runtimeSubjectHandleFactory?: (runtimeSubjectId: string) => unknown;
}

export type ApiBindings = Env &
  ApiCommandQueueBinding &
  OptionalDevelopmentAuthBindings &
  OptionalLocalProviderFetchProxyBindings &
  OptionalProductAnalyticsBindings &
  OptionalRuntimeBindings &
  OptionalSkillsShBindings &
  OptionalVendorProbeBindings &
  OptionalRuntimeSubjectPlatformBindings;

export interface ApiGatewayEnvironment {
  Bindings: ApiBindings;
  Variables: {
    publicApiCaller: PersonalAccessTokenCaller | undefined;
  };
}
