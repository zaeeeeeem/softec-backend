import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Length, Min } from 'class-validator';

export class CreateExpenseDto {
  @ApiProperty({ example: '2026-03-15', format: 'date' })
  @IsString()
  date!: string;

  @ApiProperty({ example: 2500, description: 'Amount in PKR (integer)' })
  @IsInt()
  @Min(1)
  amount!: number;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  expenseCategoryId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  paymentAccountId!: string;

  @ApiProperty({ example: 'Monthly office rent', minLength: 3, maxLength: 500 })
  @IsString()
  @Length(3, 500)
  description!: string;
}
