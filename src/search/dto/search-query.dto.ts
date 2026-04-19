import { IsString, IsOptional, IsInt, Min, Max, MinLength } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SearchQueryDto {
  @ApiProperty({ example: 'ali', description: 'Search term (min 2 chars)' })
  @IsString()
  @MinLength(2)
  q!: string;

  @ApiPropertyOptional({
    example: 'customers,suppliers',
    description: 'Comma-separated types to search. Defaults to all. Valid: customers, suppliers, products, accounts',
  })
  @IsOptional()
  @IsString()
  types?: string;

  @ApiPropertyOptional({ example: 5, minimum: 1, maximum: 20, default: 5, type: 'number' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit: number = 5;
}
