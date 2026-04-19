import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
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
} from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { ApiErrorResponse } from '../common/swagger/api-error-response.dto';
import { ExpenseCategoriesService } from './expense-categories.service';
import { CreateExpenseCategoryDto } from './dto/create-expense-category.dto';
import { ExpenseCategoryListResponseDto, ExpenseCategoryResponseDto } from './dto/expense-category-response.dto';
import { ListExpenseCategoriesQueryDto } from './dto/list-expense-categories-query.dto';
import { UpdateExpenseCategoryDto } from './dto/update-expense-category.dto';

@ApiTags('Expense Categories')
@ApiBearerAuth('bearer')
@Controller('expense-categories')
export class ExpenseCategoriesController {
  constructor(private expenseCategoriesService: ExpenseCategoriesService) {}

  @Post()
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Create expense category' })
  @ApiCreatedResponse({ description: 'Expense category created', type: ExpenseCategoryResponseDto })
  @ApiBadRequestResponse({ description: 'Validation failed', type: ApiErrorResponse })
  @ApiConflictResponse({ description: 'Expense category name already exists', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  create(@Body() dto: CreateExpenseCategoryDto) {
    return this.expenseCategoriesService.create(dto);
  }

  @Get()
  @ApiOperation({ summary: 'List expense categories' })
  @ApiOkResponse({ description: 'Expense category list', type: ExpenseCategoryListResponseDto })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'INACTIVE', 'ALL'] })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  findAll(@Query() query: ListExpenseCategoriesQueryDto) {
    return this.expenseCategoriesService.findAll(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get expense category by id' })
  @ApiParam({ name: 'id', description: 'Expense category UUID' })
  @ApiOkResponse({ description: 'Expense category detail', type: ExpenseCategoryResponseDto })
  @ApiNotFoundResponse({ description: 'Expense category not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Invalid UUID', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenseCategoriesService.findOne(id);
  }

  @Patch(':id')
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Update expense category' })
  @ApiParam({ name: 'id', description: 'Expense category UUID' })
  @ApiOkResponse({ description: 'Expense category updated', type: ExpenseCategoryResponseDto })
  @ApiNotFoundResponse({ description: 'Expense category not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'Validation failed or system category update attempted', type: ApiErrorResponse })
  @ApiConflictResponse({ description: 'Expense category name already exists', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseCategoryDto) {
    return this.expenseCategoriesService.update(id, dto);
  }

  @Delete(':id')
  @Roles('OWNER', 'ADMIN')
  @ApiOperation({ summary: 'Soft-delete expense category' })
  @ApiParam({ name: 'id', description: 'Expense category UUID' })
  @ApiOkResponse({ description: 'Expense category marked inactive', type: ExpenseCategoryResponseDto })
  @ApiNotFoundResponse({ description: 'Expense category not found', type: ApiErrorResponse })
  @ApiBadRequestResponse({ description: 'System category or posted usage prevents deletion', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.expenseCategoriesService.remove(id);
  }
}
