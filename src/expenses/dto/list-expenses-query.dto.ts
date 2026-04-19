import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class ListExpensesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ example: '2026-03-01', format: 'date' })
  @IsOptional()
  @IsString()
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-03-31', format: 'date' })
  @IsOptional()
  @IsString()
  dateTo?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  expenseCategoryId?: string;

  @ApiPropertyOptional({ enum: ['DRAFT', 'POSTED', 'VOIDED', 'ALL'], default: 'ALL' })
  @IsOptional()
  @IsIn(['DRAFT', 'POSTED', 'VOIDED', 'ALL'])
  status: 'DRAFT' | 'POSTED' | 'VOIDED' | 'ALL' = 'ALL';
}
