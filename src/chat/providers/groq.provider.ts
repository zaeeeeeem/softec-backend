import { Injectable } from '@nestjs/common';
import OpenAI from 'openai';
import { ChatMessage, ILlmProvider, NonStreamResponse } from './llm-provider.interface';

@Injectable()
export class GroqProvider implements ILlmProvider {
  private readonly client: OpenAI;
  readonly providerName = 'groq';
  readonly modelName: string;

  constructor() {
    this.modelName = process.env['GROQ_MODEL'] ?? 'llama-3.3-70b-versatile';
    this.client = new OpenAI({
      apiKey: process.env['GROQ_API_KEY'] ?? '',
      baseURL: 'https://api.groq.com/openai/v1',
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
    } as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming);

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
