import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID } from 'class-validator';

export class PostExpenseDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  idempotencyKey!: string;
}
