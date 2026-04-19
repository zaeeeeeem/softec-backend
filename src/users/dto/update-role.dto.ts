import { IsIn, IsOptional, IsString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateRoleDto {
  @ApiProperty({ enum: ['OWNER', 'ADMIN', 'STAFF', 'VIEWER'] })
  @IsIn(['OWNER', 'ADMIN', 'STAFF', 'VIEWER'])
  role!: string;

  @ApiPropertyOptional({ example: 'Promoted to admin' })
  @IsOptional()
  @IsString()
  reason?: string;
}
