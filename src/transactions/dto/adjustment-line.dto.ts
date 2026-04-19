import { IsUUID, IsInt, Min, IsEnum, IsString, MaxLength, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AdjustmentLineDto {
  @ApiProperty({ example: 'variant-uuid', description: 'ProductVariant UUID (specific size)' })
  @IsUUID()
  variantId!: string;

  @ApiProperty({ example: 5 })
  @IsInt()
  @Min(1)
  quantity!: number;

  @ApiProperty({ enum: ['IN', 'OUT'], example: 'IN' })
  @IsEnum(['IN', 'OUT'])
  direction!: 'IN' | 'OUT';

  @ApiProperty({ example: 'Damaged goods write-off', maxLength: 500 })
  @IsString()
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional({
    example: 1000,
    description: 'Required for IN adjustments only. Unit cost in PKR (integer).',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  unitCost?: number;
}
