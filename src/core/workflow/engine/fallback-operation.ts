import { resolveProviderAlias } from '../../../shared/types/provider.js';
import { RATE_LIMIT_ERROR_MESSAGE } from '../../models/response.js';
import type {
  FallbackContext,
  FallbackOperationOrigin,
} from '../../models/types.js';
import type { RateLimitFallbackProvider } from '../../models/workflow-types.js';
import type {
  RuntimeStepResolution,
  StepProviderInfo,
} from '../types.js';

export function reviewerOperationOrigin(
  reviewerStepName: string,
): FallbackOperationOrigin {
  return Object.freeze({
    stage: 'reviewer',
    reviewerStepName,
  });
}

export function sameFallbackOperationOrigin(
  left: FallbackOperationOrigin,
  right: FallbackOperationOrigin,
): boolean {
  return left.stage === right.stage
    && left.reviewerStepName === right.reviewerStepName;
}

export function fallbackTargetsOperation(
  fallback: FallbackContext | undefined,
  origin: FallbackOperationOrigin,
): fallback is FallbackContext {
  return fallback !== undefined
    && sameFallbackOperationOrigin(fallback.origin, origin);
}

function fallbackProviderInfo(fallback: FallbackContext): StepProviderInfo {
  return {
    provider: fallback.currentProvider,
    model: fallback.currentModel,
    providerSource: 'step',
    modelSource: fallback.currentModel !== undefined ? 'step' : undefined,
  };
}

export function runtimeForOperation(
  runtime: RuntimeStepResolution | undefined,
  origin: FallbackOperationOrigin,
  baseProviderInfo?: StepProviderInfo,
): RuntimeStepResolution | undefined {
  if (!fallbackTargetsOperation(runtime?.fallback, origin)) {
    const operationRuntime = runtime?.fallback === undefined
      ? runtime
      : {
          ...runtime,
          fallback: undefined,
        };
    return baseProviderInfo === undefined
      ? operationRuntime
      : { ...operationRuntime, providerInfo: baseProviderInfo };
  }
  const resolvedFallbackProviderInfo = fallbackProviderInfo(runtime.fallback);
  const optionSource = [runtime.providerInfo, baseProviderInfo].find(
    (providerInfo) =>
      resolveProviderAlias(providerInfo?.provider) === resolveProviderAlias(resolvedFallbackProviderInfo.provider)
      && providerInfo?.model === resolvedFallbackProviderInfo.model,
  );
  return {
    ...runtime,
    providerInfo: {
      ...resolvedFallbackProviderInfo,
      ...(optionSource?.providerOptions !== undefined
        ? { providerOptions: optionSource.providerOptions }
        : {}),
      ...(optionSource?.permissionMode !== undefined
        ? { permissionMode: optionSource.permissionMode }
        : {}),
    },
  };
}

export function fallbackContextForOperation(
  runtime: RuntimeStepResolution | undefined,
  origin: FallbackOperationOrigin,
): FallbackContext | undefined {
  return fallbackTargetsOperation(runtime?.fallback, origin)
    ? runtime.fallback
    : undefined;
}

type ProviderModel = { provider?: StepProviderInfo['provider']; model?: StepProviderInfo['model'] };

export function sameFallbackProvider(
  candidate: RateLimitFallbackProvider,
  current: ProviderModel,
): boolean {
  if (resolveProviderAlias(candidate.provider) !== resolveProviderAlias(current.provider)) {
    return false;
  }
  if (candidate.model === undefined) {
    return true;
  }
  return candidate.model === current.model;
}

export function pickNextFallbackProvider(
  switchChain: readonly RateLimitFallbackProvider[] | undefined,
  current: ProviderModel,
  attempted: readonly RateLimitFallbackProvider[],
): RateLimitFallbackProvider | undefined {
  if (!switchChain || switchChain.length === 0) {
    return undefined;
  }
  return switchChain.find((candidate) => (
    !sameFallbackProvider(candidate, current)
    && !attempted.some((tried) => sameFallbackProvider(candidate, tried))
  ));
}

export function createFallbackContext(options: {
  stepName: string;
  reportDir: string;
  originalIteration: number;
  origin: FallbackOperationOrigin;
  previous: RateLimitFallbackProvider;
  next: RateLimitFallbackProvider;
}): FallbackContext {
  return {
    reason: 'rate_limited',
    reasonDetail: RATE_LIMIT_ERROR_MESSAGE,
    originalIteration: options.originalIteration,
    previousProvider: options.previous.provider,
    ...(options.previous.model !== undefined ? { previousModel: options.previous.model } : {}),
    currentProvider: options.next.provider,
    ...(options.next.model !== undefined ? { currentModel: options.next.model } : {}),
    stepName: options.stepName,
    reportDir: options.reportDir,
    origin: options.origin,
  };
}
