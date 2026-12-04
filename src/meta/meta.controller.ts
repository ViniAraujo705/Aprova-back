import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import {
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import {
  AuthUser,
  CurrentUser,
} from '../auth/decorators/current-user.decorator';
import { PlansService } from '../plans/plans.service';
import { resolveFrontendUrl } from '../common/frontend-url.util';
import { MetaService } from './meta.service';
import { MetaGraphService } from './meta-graph.service';
import { LinkSocialProfileDto } from './dto/link-profile.dto';

const STATE_PURPOSE = 'meta-connect';

/**
 * Conexao da AGENCIA (nao do usuario) com a Meta, usada pelo agendamento de
 * publicacoes. Conectar/desconectar/vincular e do owner; o status (com a
 * lista de perfis) tambem e liberado ao editor, que agenda publicacoes.
 *
 * Rotas publicas: o callback do OAuth (redirect do navegador, sem
 * Authorization - o `state` carrega usuario e conta assinados) e os dois
 * callbacks exigidos pela Meta para o App Review (desautorizacao e
 * exclusao de dados), autenticados pelo `signed_request`.
 */
@ApiTags('meta')
@Controller('integrations/meta')
export class MetaController {
  private readonly logger = new Logger(MetaController.name);

  constructor(
    private readonly meta: MetaService,
    private readonly graph: MetaGraphService,
    private readonly plans: PlansService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  @Get('connect')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.owner)
  @ApiOperation({
    summary:
      'URL do Facebook Login para conectar as Paginas e Instagram da agencia.',
  })
  async connect(@CurrentUser() user: AuthUser): Promise<{ url: string }> {
    await this.plans.assertFeature(user.accountId, 'publishContent');
    const state = this.jwt.sign(
      { sub: user.id, acc: user.accountId, purpose: STATE_PURPOSE },
      { expiresIn: '10m' },
    );
    return { url: this.meta.generateAuthUrl(state) };
  }

  @Get('callback')
  @ApiExcludeEndpoint()
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (error || !code || !state) {
      res.redirect(this.frontendUrl(error ? 'cancelado' : 'erro'));
      return;
    }
    try {
      const payload = this.jwt.verify<{
        sub: string;
        acc: string;
        purpose: string;
      }>(state);
      if (payload.purpose !== STATE_PURPOSE || !payload.acc) {
        throw new Error('state com purpose inesperado');
      }
      await this.meta.connect(payload.acc, payload.sub, code);
      res.redirect(this.frontendUrl('conectado'));
    } catch (err) {
      this.logger.warn(
        `Falha ao concluir conexao com a Meta: ${(err as Error).message}`,
      );
      res.redirect(this.frontendUrl('erro'));
    }
  }

  @Get('status')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.owner, UserRole.editor)
  @ApiOperation({
    summary: 'Status da conexao com a Meta e perfis disponiveis para publicar.',
  })
  status(@CurrentUser() user: AuthUser) {
    return this.meta.status(user.accountId);
  }

  @Post('profiles/sync')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.owner)
  @ApiOperation({
    summary:
      'Busca de novo na Meta as Paginas/Instagram da conta conectada (ex.: cliente novo deu acesso).',
  })
  sync(@CurrentUser() user: AuthUser) {
    return this.meta.syncProfiles(user.accountId);
  }

  @Patch('profiles/:id')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.owner)
  @ApiOperation({ summary: 'Vincula um perfil a um cliente da agencia.' })
  link(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: LinkSocialProfileDto,
  ) {
    return this.meta.linkProfile(user.accountId, id, dto.clienteId ?? null);
  }

  @Delete('disconnect')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.owner)
  @ApiOperation({
    summary:
      'Desconecta a Meta. Publicacoes agendadas param de sair ate reconectar.',
  })
  async disconnect(
    @CurrentUser() user: AuthUser,
  ): Promise<{ disconnected: true }> {
    await this.meta.disconnect(user.accountId);
    return { disconnected: true };
  }

  /** Meta -> "Deauthorize callback URL": o usuario removeu o app no Facebook. */
  @Post('deauthorize')
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async deauthorize(
    @Body('signed_request') signedRequest: string,
  ): Promise<{ ok: boolean }> {
    const payload = this.graph.parseSignedRequest(signedRequest);
    if (!payload?.user_id) return { ok: false };
    await this.meta.forgetFacebookUser(payload.user_id);
    return { ok: true };
  }

  /**
   * Meta -> "Data deletion request URL". A resposta precisa ter `url` (onde
   * o usuario acompanha o pedido) e `confirmation_code`. A exclusao aqui e
   * imediata (so guardamos tokens e ids de perfis).
   */
  @Post('data-deletion')
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async dataDeletion(
    @Body('signed_request') signedRequest: string,
  ): Promise<{ url: string; confirmation_code: string }> {
    const payload = this.graph.parseSignedRequest(signedRequest);
    const code = this.meta.newConfirmationCode();
    if (payload?.user_id) {
      await this.meta.forgetFacebookUser(payload.user_id);
    }
    const origin = resolveFrontendUrl(this.config);
    return {
      url: `${origin}/exclusao-de-dados?codigo=${code}`,
      confirmation_code: code,
    };
  }

  private frontendUrl(status: 'conectado' | 'erro' | 'cancelado'): string {
    const origin = resolveFrontendUrl(this.config);
    return `${origin}/configuracoes/integracoes?meta=${status}`;
  }
}
