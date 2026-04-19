import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsNotEmpty, IsStrongPassword, IsString, Length } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateUserDto {
  @ApiProperty({ example: 'Jane Smith' })
  @IsString()
  @IsNotEmpty()
  @Length(2, 100)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  fullName!: string;

  @ApiProperty({ example: 'jane@example.com' })
  @IsEmail()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  email!: string;

  @ApiProperty({ example: 'StrongPass123', description: 'Min 8 chars, 1 uppercase, 1 lowercase, 1 number' })
  @IsStrongPassword({
    minLength: 8,
    minLowercase: 1,
    minUppercase: 1,
    minNumbers: 1,
    minSymbols: 0,
  })
  password!: string;

  @ApiProperty({ enum: ['OWNER', 'ADMIN', 'STAFF', 'VIEWER'] })
  @IsIn(['OWNER', 'ADMIN', 'STAFF', 'VIEWER'])
  role!: string;
}
