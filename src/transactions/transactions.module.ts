import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { AccountsModule } from '../accounts/accounts.module';
import { TransactionsController } from './transactions.controller';
import { TransactionsService } from './transactions.service';
import { PostingService } from './posting.service';

@Module({
  imports: [PrismaModule, AccountsModule],
  controllers: [TransactionsController],
  providers: [TransactionsService, PostingService],
  exports: [TransactionsService],
})
export class TransactionsModule {}
