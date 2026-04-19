import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { SearchService } from './search.service';
import { SearchQueryDto } from './dto/search-query.dto';
import { SearchResponseDto } from './dto/search-response.dto';
import { ApiErrorResponse } from '../common/swagger/api-error-response.dto';

@ApiTags('Search')
@ApiBearerAuth('bearer')
@Controller('search')
export class SearchController {
  constructor(private searchService: SearchService) {}

  @Get()
  @ApiOperation({
    summary: 'Unified search for command palette',
    description:
      'Searches customers, suppliers, products, and payment accounts in parallel. ' +
      'Returns a flat array of results grouped by type. Each result includes a ' +
      'pre-formatted `subtitle` and a `meta` object with raw values for frontend formatting.',
  })
  @ApiQuery({ name: 'q', required: true, type: String, description: 'Search term — minimum 2 characters', example: 'ali' })
  @ApiQuery({
    name: 'types',
    required: false,
    type: String,
    description: 'Comma-separated entity types to search. Omit to search all. Valid values: customers, suppliers, products, accounts',
    example: 'customers,suppliers',
  })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max results per type (1–20). Default: 5', example: 5 })
  @ApiOkResponse({ description: 'Search results', type: SearchResponseDto })
  @ApiBadRequestResponse({ description: 'q must be at least 2 characters', type: ApiErrorResponse })
  @ApiUnauthorizedResponse({ description: 'Unauthorized', type: ApiErrorResponse })
  search(@Query() query: SearchQueryDto) {
    return this.searchService.search(query.q, query.types, query.limit);
  }
}
