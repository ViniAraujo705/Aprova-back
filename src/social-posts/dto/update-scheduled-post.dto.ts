import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';
import { LEGENDA_MAX } from '../social-posts.constants';

export class UpdateScheduledPostDto {
  @ApiPropertyOptional({ maxLength: LEGENDA_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(LEGENDA_MAX)
  legenda?: string;

  @ApiPropertyOptional({ description: 'Novo horario (ISO 8601 com fuso).' })
  @IsOptional()
  @IsDateString()
  agendadoPara?: string;
}
