import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ExpenseCategoryResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  tenantId!: string;

  @ApiProperty({ example: 'Delivery Expense' })
  name!: string;

  @ApiPropertyOptional({ example: 'System category for delivery charges', nullable: true })
  description?: string | null;

  @ApiProperty({ example: true })
  isSystem!: boolean;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  createdBy?: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

export class ExpenseCategoryListMetaDto {
  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 20 })
  limit!: number;

  @ApiProperty({ example: 2 })
  total!: number;

  @ApiProperty({ example: 1 })
  totalPages!: number;
}

export class ExpenseCategoryListResponseDto {
  @ApiProperty({ type: [ExpenseCategoryResponseDto] })
  data!: ExpenseCategoryResponseDto[];

  @ApiProperty({ type: ExpenseCategoryListMetaDto })
  meta!: ExpenseCategoryListMetaDto;
}
