import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length } from 'class-validator';

export class VoidExpenseDto {
  @ApiPropertyOptional({ example: 'Posted in error' })
  @IsOptional()
  @IsString()
  @Length(0, 255)
  reason?: string;
}
