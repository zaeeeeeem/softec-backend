import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { GroqProvider } from './groq.provider';
import { GeminiProvider } from './gemini.provider';
import { ChatMessage, NonStreamResponse } from './llm-provider.interface';

const BACKOFFS_MS = [200, 500, 1000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class ProviderRouter {
  private readonly logger = new Logger(ProviderRouter.name);

  constructor(
    private readonly groq: GroqProvider,
    private readonly gemini: GeminiProvider,
  ) {}

  async chat(messages: ChatMessage[], tools: object[]): Promise<NonStreamResponse> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.groq.chat(messages, tools);
      } catch (err) {
        this.logger.warn(`Groq attempt ${attempt + 1}/3 failed: ${(err as Error).message}`);
        if (attempt < 2) await sleep(BACKOFFS_MS[attempt]);
      }
    }

    try {
      this.logger.log('Falling back to Gemini');
      return await this.gemini.chat(messages, tools);
    } catch (err) {
      this.logger.error(`Gemini fallback also failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('AI service temporarily unavailable. Please try again shortly.');
    }
  }

  async *stream(messages: ChatMessage[], provider: 'groq' | 'gemini'): AsyncIterable<string> {
    const p = provider === 'gemini' ? this.gemini : this.groq;
    yield* p.stream(messages);
  }
}
