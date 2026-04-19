export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface NonStreamResponse {
  content: string | null;
  tool_calls: ToolCall[] | undefined;
  providerName: string;
  modelName: string;
}

export interface ILlmProvider {
  readonly providerName: string;
  readonly modelName: string;
  chat(messages: ChatMessage[], tools: object[]): Promise<NonStreamResponse>;
}
