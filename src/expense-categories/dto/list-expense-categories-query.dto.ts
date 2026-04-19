import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString } from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

export class ListExpenseCategoriesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ example: 'Delivery', description: 'Case-insensitive name search' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ enum: ['ACTIVE', 'INACTIVE', 'ALL'], default: 'ACTIVE' })
  @IsOptional()
  @IsIn(['ACTIVE', 'INACTIVE', 'ALL'])
  status: 'ACTIVE' | 'INACTIVE' | 'ALL' = 'ACTIVE';
}
