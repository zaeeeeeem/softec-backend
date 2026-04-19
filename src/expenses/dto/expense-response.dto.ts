import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ExpenseResponseDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  tenantId!: string;

  @ApiProperty({ example: '2026-03-15', format: 'date' })
  expenseDate!: string;

  @ApiProperty({ example: 2500 })
  amount!: number;

  @ApiProperty({ format: 'uuid' })
  expenseCategoryId!: string;

  @ApiProperty({ example: 'Utilities' })
  categoryName!: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  paymentAccountId?: string | null;

  @ApiPropertyOptional({ example: 'Main Cash', nullable: true })
  paymentAccountName?: string | null;

  @ApiPropertyOptional({ example: 'Tea and snacks for client meeting', nullable: true })
  description?: string | null;

  @ApiProperty({ enum: ['DRAFT', 'POSTED', 'VOIDED'] })
  status!: string;

  @ApiPropertyOptional({ example: '2026', nullable: true })
  series?: string | null;

  @ApiPropertyOptional({ example: 'EXP-2026-0001', nullable: true })
  documentNumber?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  idempotencyKey?: string | null;

  @ApiPropertyOptional({ example: 'Posted in error', nullable: true })
  voidReason?: string | null;

  @ApiPropertyOptional({ format: 'date-time', nullable: true })
  voidedAt?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  voidedBy?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  createdBy?: string | null;

  @ApiPropertyOptional({
    type: Object,
    nullable: true,
    description: 'User who created this expense',
    example: { fullName: 'John Doe' },
  })
  createdByUser?: { fullName: string } | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

export class ExpenseListMetaDto {
  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 20 })
  limit!: number;

  @ApiProperty({ example: 4 })
  total!: number;

  @ApiProperty({ example: 1 })
  totalPages!: number;
}

export class ExpenseListResponseDto {
  @ApiProperty({ type: [ExpenseResponseDto] })
  data!: ExpenseResponseDto[];

  @ApiProperty({ type: ExpenseListMetaDto })
  meta!: ExpenseListMetaDto;
}
