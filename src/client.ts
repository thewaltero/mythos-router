// ─────────────────────────────────────────────────────────────
//  mythos-router :: client.ts
//  Backward-compatible facade over the Provider Orchestrator
//
//  This file preserves the original API surface so that existing
//  consumers (chat.ts, dream.ts, verify.ts, SDK users) continue
//  to work without changes. Under the hood, it delegates to the
//  ProviderOrchestrator for retry, fallback, and scoring.
// ─────────────────────────────────────────────────────────────

import { AnthropicProvider } from './providers/anthropic.js';
import { OpenAIProvider } from './providers/openai.js';
import { ProviderOrchestrator } from './providers/orchestrator.js';
import type { Message, UnifiedResponse } from './providers/types.js';
import {
  SYSTEM_PROMPT,
  MODELS, DEFAULT_OPENAI_MODEL, DEFAULT_DEEPSEEK_MODEL,
  validateApiKey,
  validateProviderKeys,
  MAX_OUTPUT_TOKENS_STREAM,
  MAX_OUTPUT_TOKENS_SEND,
  type EffortLevel,
} from './config.js';
import { c, theme } from './utils.js';
import { resolveWorkspace, type WorkspaceInput } from './workspace.js';

// ── Re-export Message for backward compatibility ─────────────
export type { Message } from './providers/types.js';

// ── Legacy Response Type (backward-compatible) ───────────────
export interface MythosResponse {
  thinking: string;
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** Provider metadata (new — optional for backward compat) */
  _orchestration?: {
    providerId: string;
    modelId: string;
    fallbackTriggered: boolean;
    incomplete: boolean;
    latencyMs: number;
  };
}

// ── Workspace-scoped Orchestrators ──────────────────────────
const orchestrators = new Map<string, ProviderOrchestrator>();

function configuredTiers(provider: string) {
  return Object.fromEntries(['low', 'medium', 'high'].map(level =>
    [level, process.env['MYTHOS_' + provider + '_MODEL_' + level.toUpperCase()]?.trim()]
  ).filter(([, value]) => value));
}

export function getOrchestrator(workspaceInput?: WorkspaceInput): ProviderOrchestrator {
  const workspace = resolveWorkspace(workspaceInput);
  const existing = orchestrators.get(workspace.rootDir);
  if (existing) return existing;

  const providers = validateProviderKeys();
  const orchestrator = new ProviderOrchestrator(undefined, workspace);

  if (providers.anthropic) {
    orchestrator.registerProvider(new AnthropicProvider(providers.anthropic), { priority: 0 });
  }
  if (providers.openai) {
    orchestrator.registerProvider(new OpenAIProvider({
      id: 'openai',
      tiers: configuredTiers('OPENAI'),
      apiKey: providers.openai,
      baseUrl: process.env.MYTHOS_OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1',
      defaultModel: process.env.MYTHOS_OPENAI_MODEL?.trim() || DEFAULT_OPENAI_MODEL,
    }), { priority: providers.anthropic ? 1 : 0 });
  }
  if (providers.deepseek) {
    orchestrator.registerProvider(new OpenAIProvider({
      id: 'deepseek',
      tiers: configuredTiers('DEEPSEEK'),
      apiKey: providers.deepseek,
      baseUrl: process.env.MYTHOS_DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com/v1',
      defaultModel: process.env.MYTHOS_DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL,
      supportsThinking: true,
    }), { priority: providers.anthropic || providers.openai ? 2 : 0 });
  }
  if (providers.surplus) {
    orchestrator.registerProvider(new OpenAIProvider({
      id: 'surplus',
      tiers: configuredTiers('SURPLUS'),
      apiKey: providers.surplus,
      baseUrl: process.env.MYTHOS_SURPLUS_BASE_URL?.trim() || 'https://www.surplusintelligence.ai/api/inference/v1',
      defaultModel: process.env.MYTHOS_SURPLUS_MODEL?.trim() || 'claude-opus-4.8',
    }), {
      priority: providers.anthropic || providers.openai || providers.deepseek ? 3 : 0,
    });
  }

  orchestrators.set(workspace.rootDir, orchestrator);
  return orchestrator;
}

// ── Legacy getClient() (for direct SDK access if needed) ─────
import Anthropic from '@anthropic-ai/sdk';

let _client: Anthropic | null = null;
export function getClient(): Anthropic {
  if (!_client) {
    const apiKey = validateApiKey();
    _client = new Anthropic({ apiKey });
  }
  return _client;
}

// ── Convert UnifiedResponse → MythosResponse ─────────────────
function toMythosResponse(unified: UnifiedResponse): MythosResponse {
  return {
    thinking: unified.thinking,
    text: unified.text,
    inputTokens: unified.usage.inputTokens,
    outputTokens: unified.usage.outputTokens,
    _orchestration: {
      providerId: unified.metadata.providerId,
      modelId: unified.metadata.modelId,
      fallbackTriggered: unified.metadata.fallbackTriggered,
      incomplete: unified.metadata.incomplete,
      latencyMs: unified.usage.latencyMs,
    },
  };
}

export async function streamMessage(
  messages: Message[],
  effort: EffortLevel = 'high',
  onThinkingDelta?: (text: string) => void,
  onTextDelta?: (text: string) => void,
  maxTokensOverride?: number,
): Promise<MythosResponse> {
  const orchestrator = getOrchestrator();

  const unified = await orchestrator.streamMessage(messages, {
    systemPrompt: SYSTEM_PROMPT,
    maxTokens: maxTokensOverride ?? MAX_OUTPUT_TOKENS_STREAM,
    effort,
    onThinkingDelta,
    onTextDelta,
  });

  return toMythosResponse(unified);
}

export async function sendMessage(
  messages: Message[],
  effort: EffortLevel = 'low',
  systemOverride?: string,
  maxTokensOverride?: number,
): Promise<MythosResponse> {
  const orchestrator = getOrchestrator();

  const unified = await orchestrator.sendMessage(messages, {
    systemPrompt: systemOverride ?? SYSTEM_PROMPT,
    maxTokens: maxTokensOverride ?? MAX_OUTPUT_TOKENS_SEND,
    effort,
  });

  return toMythosResponse(unified);
}

// ── Token cost display ───────────────────────────────────────
export function formatTokenUsage(resp: MythosResponse): string {
  const total = resp.inputTokens + resp.outputTokens;
  const providerInfo = resp._orchestration
    ? ` ${theme.muted}via ${theme.info}${resp._orchestration.providerId}${theme.muted}/${resp._orchestration.modelId}${c.reset}`
    : '';
  const fallbackInfo = resp._orchestration?.fallbackTriggered
    ? ` ${theme.warning}(fallback)${c.reset}`
    : '';

  return (
    `${theme.muted}Tokens: ${theme.info}${resp.inputTokens.toLocaleString()}${theme.muted} in · ` +
    `${theme.info}${resp.outputTokens.toLocaleString()}${theme.muted} out · ` +
    `${theme.warning}${total.toLocaleString()}${theme.muted} total${c.reset}` +
    providerInfo + fallbackInfo
  );
}
