import type { ModelInfo, ModelRef, ProviderConfig, Settings } from '@shared/types';

export interface ResolvedModel {
  provider: ProviderConfig;
  model: ModelInfo | null;
  ref: ModelRef;
}

export function resolveModel(settings: Settings | null, ref: ModelRef | null): ResolvedModel | null {
  if (!settings || !ref) return null;
  const provider = settings.providers.find((p) => p.id === ref.providerId);
  if (!provider) return null;
  const model = provider.models.find((m) => m.id === ref.modelId) ?? null;
  return { provider, model, ref };
}

export function sameModel(a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean {
  return !!a && !!b && a.providerId === b.providerId && a.modelId === b.modelId;
}

export function modelLabel(model: ModelInfo | null, ref: ModelRef): string {
  return model?.label || ref.modelId;
}

/** Context window to compare `contextTokens` against, when known. */
export function contextWindowOf(resolved: ResolvedModel | null): number | null {
  if (!resolved) return null;
  if (resolved.provider.kind === 'ollama' && resolved.provider.contextLength) return resolved.provider.contextLength;
  return resolved.model?.contextWindow ?? null;
}

export function hasAnyModel(settings: Settings | null): boolean {
  return !!settings?.providers.some((p) => p.models.length > 0);
}
