import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ChatMessageDto {
  @IsNotEmpty()
  @IsString()
  @MaxLength(2000)
  message!: string;
}
