import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface ToolCallLog {
  name: string;
  args: Record<string, unknown>;
  resultPreview: string;
  latencyMs: number;
  error?: string;
}

export interface ChatLogPayload {
  tenantId: string;
  userId: string;
  userMessage: string;
  toolCalls?: ToolCallLog[];
  finalAnswer?: string;
  provider: string;
  modelUsed: string;
  totalLatency: number;
  errorCode?: string;
  errorMessage?: string;
}

@Injectable()
export class ChatLogService {
  private readonly logger = new Logger(ChatLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  log(payload: ChatLogPayload): void {
    this.prisma.chatLog
      .create({
        data: {
          tenantId: payload.tenantId,
          userId: payload.userId,
          userMessage: payload.userMessage,
          toolCalls: (payload.toolCalls ?? undefined) as any,
          finalAnswer: payload.finalAnswer,
          provider: payload.provider,
          modelUsed: payload.modelUsed,
          totalLatency: payload.totalLatency,
          errorCode: payload.errorCode,
          errorMessage: payload.errorMessage,
        },
      })
      .catch((err: Error) => this.logger.error(`ChatLog write failed: ${err.message}`));
  }
}
