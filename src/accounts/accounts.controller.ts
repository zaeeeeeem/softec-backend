import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AccountsService } from './accounts.service';
import { getContext } from '../common/request-context';
import { UnauthorizedException } from '@nestjs/common';
import { ApiErrorResponse } from '../common/swagger/api-error-response.dto';

@ApiTags('Accounts')
@ApiBearerAuth('bearer')
@Controller('accounts')
export class AccountsController {
  constructor(private accountsService: AccountsService) {}

  @Get()
  @ApiOperation({ summary: 'List chart of accounts for the current tenant' })
  @ApiQuery({ name: 'type',    required: false, type: String, description: 'Filter by account type (ASSET, LIABILITY, EQUITY, REVENUE, COGS, EXPENSE)' })
  @ApiQuery({ name: 'subtype', required: false, type: String, description: 'Filter by account subtype (e.g. CASH, ACCOUNTS_RECEIVABLE, INVENTORY, ACCOUNTS_PAYABLE)' })
  @ApiOkResponse({ description: 'List of accounts' })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  listAccounts(
    @Query('type')    type?:    string,
    @Query('subtype') subtype?: string,
  ) {
    const tenantId = this.requireTenantId();
    return this.accountsService.listAccounts(tenantId, { type, subtype });
  }

  @Get(':id/ledger')
  @ApiOperation({ summary: 'Get ledger statement for a specific account' })
  @ApiParam({ name: 'id', description: 'Account UUID' })
  @ApiQuery({ name: 'dateFrom', required: false, type: String, example: '2026-01-01', description: 'Start date (inclusive). If omitted, entries from the beginning of time.' })
  @ApiQuery({ name: 'dateTo',   required: false, type: String, example: '2026-12-31', description: 'End date (inclusive).' })
  @ApiOkResponse({ description: 'Account ledger statement with running balance' })
  @ApiNotFoundResponse({ description: 'Account not found', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  getAccountLedger(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo')   dateTo?:   string,
  ) {
    const tenantId = this.requireTenantId();
    return this.accountsService.getAccountLedger(tenantId, id, dateFrom, dateTo);
  }

  private requireTenantId(): string {
    const tenantId = getContext()?.tenantId;
    if (!tenantId) throw new UnauthorizedException();
    return tenantId;
  }
}
