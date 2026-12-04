import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { SocialFormato } from '@prisma/client';
import { LEGENDA_MAX } from '../social-posts.constants';

export class ScheduledPostTargetDto {
  @ApiProperty()
  @IsUUID()
  profileId: string;

  @ApiProperty({ enum: SocialFormato })
  @IsEnum(SocialFormato)
  formato: SocialFormato;
}

export class CreateScheduledPostDto {
  @ApiProperty({ description: 'Video aprovado a publicar.' })
  @IsUUID()
  videoId: string;

  @ApiPropertyOptional({ maxLength: LEGENDA_MAX })
  @IsOptional()
  @IsString()
  @MaxLength(LEGENDA_MAX)
  legenda?: string;

  @ApiPropertyOptional({
    description:
      'Quando publicar (ISO 8601 com fuso). Omitido = publicar agora.',
  })
  @IsOptional()
  @IsDateString()
  agendadoPara?: string;

  @ApiProperty({ type: [ScheduledPostTargetDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ScheduledPostTargetDto)
  targets: ScheduledPostTargetDto[];
}
