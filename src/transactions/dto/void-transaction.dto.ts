import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class VoidTransactionDto {
  @ApiPropertyOptional({ example: 'Wrong supplier entered' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
