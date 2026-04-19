import { Injectable, Logger } from '@nestjs/common';
import { ProviderRouter } from './providers/provider-router';
import { ToolExecutor } from './tools/tool-executor';
import { ChatLogService, ToolCallLog } from './persistence/chat-log.service';
import { TOOL_DEFINITIONS, TOOL_ROLES } from './tools/tool-registry';
import { SYSTEM_PROMPT } from './system-prompt';
import { ChatMessage } from './providers/llm-provider.interface';
import { getContext } from '../common/request-context';

const MAX_TOOL_CALLS = parseInt(process.env['CHAT_MAX_TOOL_CALLS_PER_TURN'] ?? '5', 10);
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = parseInt(process.env['CHAT_RATE_LIMIT_PER_MINUTE'] ?? '20', 10);

interface RateLimitEntry {
  count: number;
  windowStart: number;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private readonly rateLimitMap = new Map<string, RateLimitEntry>();

  constructor(
    private readonly router: ProviderRouter,
    private readonly executor: ToolExecutor,
    private readonly chatLog: ChatLogService,
  ) {}

  checkRateLimit(userId: string): void {
    const now = Date.now();
    const entry = this.rateLimitMap.get(userId);

    if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
      this.rateLimitMap.set(userId, { count: 1, windowStart: now });
      return;
    }

    entry.count++;
    if (entry.count > RATE_LIMIT_MAX) {
      const err = new Error('Rate limit exceeded. Slow down a bit.');
      (err as any).statusCode = 429;
      throw err;
    }
  }

  async *processMessage(userMessage: string): AsyncGenerator<string> {
    const ctx = getContext();
    const tenantId = ctx?.tenantId ?? '';
    const userId = ctx?.userId ?? '';
    const userRole = ctx?.userRole ?? '';

    const startTime = Date.now();
    const toolCallLogs: ToolCallLog[] = [];
    let finalAnswer = '';
    let providerUsed = 'featherless';
    let modelUsed = '';

    // Only expose tools the user's role is allowed to call
    const allowedTools = TOOL_DEFINITIONS.filter((t) => {
      const roles = TOOL_ROLES[t.function.name] ?? [];
      return roles.includes(userRole);
    });

    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userMessage },
    ];

    try {
      for (let i = 0; i < MAX_TOOL_CALLS; i++) {
        const response = await this.router.chat(messages, allowedTools);
        providerUsed = response.providerName;
        modelUsed = response.modelName;

        if (!response.tool_calls?.length) {
          finalAnswer = response.content ?? '';
          yield finalAnswer;
          break;
        }

        messages.push({
          role: 'assistant',
          content: response.content ?? null,
          tool_calls: response.tool_calls,
        });

        for (const tc of response.tool_calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            args = {};
          }

          const toolStart = Date.now();
          const result = await this.executor.execute(tc.function.name, args);
          const latencyMs = Date.now() - toolStart;

          const resultStr = JSON.stringify(result);
          toolCallLogs.push({
            name: tc.function.name,
            args,
            resultPreview: resultStr.slice(0, 200),
            latencyMs,
            error: (result as any)?.error,
          });

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: resultStr,
            name: tc.function.name,
          });
        }

        // Hit the cap — force a final summary turn with no tools
        if (i === MAX_TOOL_CALLS - 1) {
          messages.push({
            role: 'user',
            content: '[Please summarize what you found so far. Do not call any more tools.]',
          });
          const forced = await this.router.chat(messages, []);
          providerUsed = forced.providerName;
          modelUsed = forced.modelName;
          finalAnswer = forced.content ?? '';
          yield finalAnswer;
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      this.logger.error(`Chat processing error: ${msg}`);
      yield `Something went sideways on my end. Try again in a moment.`;
    } finally {
      this.chatLog.log({
        tenantId,
        userId,
        userMessage,
        toolCalls: toolCallLogs.length > 0 ? toolCallLogs : undefined,
        finalAnswer: finalAnswer || undefined,
        provider: providerUsed,
        modelUsed,
        totalLatency: Date.now() - startTime,
      });
    }
  }
}
