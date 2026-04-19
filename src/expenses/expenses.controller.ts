import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { ApiErrorResponse } from '../common/swagger/api-error-response.dto';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { ExpenseListResponseDto, ExpenseResponseDto } from './dto/expense-response.dto';
import { ListExpensesQueryDto } from './dto/list-expenses-query.dto';
import { PostExpenseDto } from './dto/post-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { VoidExpenseDto } from './dto/void-expense.dto';
import { ExpensesService } from './expenses.service';

@ApiTags('Expenses')
@ApiBearerAuth('bearer')
@Controller('expenses')
export class ExpensesController {
  constructor(private expensesService: ExpensesService) {}

  @Post()
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Create expense draft' })
  @ApiCreatedResponse({ description: 'Expense draft created', type: ExpenseResponseDto })
  @ApiBadRequestResponse({ description: 'Validation failed', type: ApiErrorResponse })
  @ApiUnprocessableEntityResponse({ description: 'Category or account inactive', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  create(@Body() dto: CreateExpenseDto) {
    return this.expensesService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'List expenses' })
  @ApiOkResponse({ description: 'Expense list', type: ExpenseListResponseDto })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'dateFrom', required: false, type: String })
  @ApiQuery({ name: 'dateTo', required: false, type: String })
  @ApiQuery({ name: 'expenseCategoryId', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: ['DRAFT', 'POSTED', 'VOIDED', 'ALL'] })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  findAll(@Query() query: ListExpensesQueryDto) {
    return this.expensesService.findAll(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get expense by id' })
  @ApiParam({ name: 'id', description: 'Expense UUID' })
  @ApiOkResponse({ description: 'Expense detail', type: ExpenseResponseDto })
  @ApiNotFoundResponse({ description: 'Expense not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Invalid UUID', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.expensesService.findOne(id);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Edit expense draft' })
  @ApiParam({ name: 'id', description: 'Expense UUID' })
  @ApiOkResponse({ description: 'Expense updated', type: ExpenseResponseDto })
  @ApiNotFoundResponse({ description: 'Expense not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Only DRAFT expenses can be edited', type: ApiErrorResponse })
  @ApiUnprocessableEntityResponse({ description: 'Category or account inactive', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.expensesService.update(id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Delete expense draft' })
  @ApiParam({ name: 'id', description: 'Expense UUID' })
  @ApiOkResponse({ description: 'Expense deleted', schema: { example: { message: 'Expense deleted' } } })
  @ApiNotFoundResponse({ description: 'Expense not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Only DRAFT expenses can be deleted', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.expensesService.remove(id);
  }

  @Post(':id/post')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Post expense' })
  @ApiParam({ name: 'id', description: 'Expense UUID' })
  @ApiOkResponse({ description: 'Expense posted', type: ExpenseResponseDto })
  @ApiNotFoundResponse({ description: 'Expense not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Only DRAFT expenses can be posted', type: ApiErrorResponse })
  @ApiConflictResponse({ description: 'Idempotency conflict', type: ApiErrorResponse })
  @ApiUnprocessableEntityResponse({ description: 'Category or account inactive', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  post(@Param('id', ParseUUIDPipe) id: string, @Body() dto: PostExpenseDto) {
    return this.expensesService.post(id, dto);
  }

  @Post(':id/void')
  @Roles('OWNER', 'ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Void posted expense' })
  @ApiParam({ name: 'id', description: 'Expense UUID' })
  @ApiOkResponse({ description: 'Expense voided', type: ExpenseResponseDto })
  @ApiNotFoundResponse({ description: 'Expense not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Only POSTED expenses can be voided', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  void(@Param('id', ParseUUIDPipe) id: string, @Body() dto: VoidExpenseDto) {
    return this.expensesService.void(id, dto);
  }
}
