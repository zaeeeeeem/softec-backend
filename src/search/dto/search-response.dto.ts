import { ApiProperty } from '@nestjs/swagger';

export class SearchResultItemDto {
  @ApiProperty({ example: 'customer', enum: ['customer', 'supplier', 'product', 'account'] })
  type!: 'customer' | 'supplier' | 'product' | 'account';

  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440000' })
  id!: string;

  @ApiProperty({ example: 'Ali Traders' })
  title!: string;

  @ApiProperty({ example: 'PKR 120,000' })
  subtitle!: string;

  @ApiProperty({ example: 'ACTIVE' })
  status!: string;

  @ApiProperty({
    type: Object,
    description:
      'Type-specific raw values for frontend formatting. ' +
      'customer/supplier: { balance: number, phone: string }. ' +
      'product: { sku: string | null, stock: number }. ' +
      'account: { balance: number, accountType: "CASH" | "BANK" | "WALLET" | "CARD" }.',
    example: { balance: 120000, phone: '0300-1234567' },
  })
  meta!: Record<string, unknown>;
}

export class SearchResponseDto {
  @ApiProperty({ type: [SearchResultItemDto] })
  results!: SearchResultItemDto[];
}
