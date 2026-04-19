import { Injectable } from '@nestjs/common';
import OpenAI from 'openai';
import { ChatMessage, ILlmProvider, NonStreamResponse } from './llm-provider.interface';

@Injectable()
export class FeatherlessProvider implements ILlmProvider {
  private readonly client: OpenAI;
  readonly providerName = 'featherless';
  readonly modelName: string;

  constructor() {
    this.modelName = process.env['FEATHERLESS_MODEL'] ?? 'Qwen/Qwen3-32B';
    this.client = new OpenAI({
      apiKey: process.env['FEATHERLESS_API_KEY'] ?? '',
      baseURL: process.env['FEATHERLESS_BASE_URL'] ?? 'https://api.featherless.ai/v1',
      timeout: parseInt(process.env['CHAT_REQUEST_TIMEOUT_MS'] ?? '30000', 10),
    });
  }

  async chat(messages: ChatMessage[], tools: object[]): Promise<NonStreamResponse> {
    const response = await this.client.chat.completions.create({
      model: this.modelName,
      messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
      ...(tools.length > 0 && {
        tools: tools as OpenAI.Chat.ChatCompletionTool[],
        tool_choice: 'auto',
      }),
      // Disable chain-of-thought reasoning on Qwen3 — cuts latency from ~90s to ~5s
      extra_body: { enable_thinking: false },
    } as any);

    const choice = response.choices[0];
    return {
      content: choice.message.content ?? null,
      tool_calls: choice.message.tool_calls
        ?.filter((tc): tc is Extract<typeof tc, { type: 'function' }> => tc.type === 'function')
        .map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: (tc as any).function.name, arguments: (tc as any).function.arguments },
        })),
      providerName: this.providerName,
      modelName: this.modelName,
    };
  }

  async *stream(messages: ChatMessage[]): AsyncIterable<string> {
    const stream = await this.client.chat.completions.create({
      model: this.modelName,
      messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
      stream: true,
    });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) yield delta;
    }
  }
}
