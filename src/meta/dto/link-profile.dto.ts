import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID, ValidateIf } from 'class-validator';

export class LinkSocialProfileDto {
  @ApiPropertyOptional({
    nullable: true,
    description: 'Cliente da agencia dono deste perfil. null desfaz o vinculo.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  clienteId: string | null;
}
