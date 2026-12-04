import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import {
  AuthUser,
  CurrentUser,
} from '../auth/decorators/current-user.decorator';
import { PlansService } from '../plans/plans.service';
import { SocialInsightsService } from './social-insights.service';

const PERIODOS = [7, 30, 90];

function parseDias(raw: string | undefined): number {
  const dias = Number(raw);
  return PERIODOS.includes(dias) ? dias : 30;
}

@ApiTags('social-insights')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.owner, UserRole.editor)
@Controller('social-insights')
export class SocialInsightsController {
  constructor(
    private readonly insights: SocialInsightsService,
    private readonly plans: PlansService,
  ) {}

  @Get('clientes/:clienteId')
  @ApiOperation({
    summary:
      'Insights do Instagram/Facebook do cliente (todas as publicacoes dos perfis vinculados). dias = 7 | 30 | 90.',
  })
  async get(
    @CurrentUser() user: AuthUser,
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Query('dias') dias?: string,
  ) {
    await this.plans.assertFeature(user.accountId, 'publishContent');
    return this.insights.forClient(user.accountId, clienteId, parseDias(dias));
  }

  @Post('clientes/:clienteId/atualizar')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Busca de novo na Meta os insights do cliente.' })
  async refresh(
    @CurrentUser() user: AuthUser,
    @Param('clienteId', ParseUUIDPipe) clienteId: string,
    @Query('dias') dias?: string,
  ) {
    await this.plans.assertFeature(user.accountId, 'publishContent');
    return this.insights.refreshClient(
      user.accountId,
      clienteId,
      parseDias(dias),
    );
  }
}
