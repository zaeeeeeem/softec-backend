import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { GroqProvider } from './providers/groq.provider';
import { GeminiProvider } from './providers/gemini.provider';
import { ProviderRouter } from './providers/provider-router';
import { ToolExecutor } from './tools/tool-executor';
import { ChatLogService } from './persistence/chat-log.service';
import { ReportsModule } from '../reports/reports.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { SearchModule } from '../search/search.module';
import { TransactionsModule } from '../transactions/transactions.module';

@Module({
  imports: [ReportsModule, DashboardModule, SearchModule, TransactionsModule],
  controllers: [ChatController],
  providers: [
    ChatService,
    GroqProvider,
    GeminiProvider,
    ProviderRouter,
    ToolExecutor,
    ChatLogService,
  ],
})
export class ChatModule {}
