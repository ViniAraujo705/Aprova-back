import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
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
import { SocialPostsService } from './social-posts.service';
import { CreateScheduledPostDto } from './dto/create-scheduled-post.dto';
import { UpdateScheduledPostDto } from './dto/update-scheduled-post.dto';
import { ListScheduledPostsDto } from './dto/list-scheduled-posts.dto';

@ApiTags('social-posts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.owner, UserRole.editor)
@Controller('social-posts')
export class SocialPostsController {
  constructor(private readonly posts: SocialPostsService) {}

  @Post()
  @ApiOperation({
    summary:
      'Agenda (ou publica agora) um video aprovado no Instagram/Facebook.',
  })
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateScheduledPostDto) {
    return this.posts.create(user, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Publicacoes agendadas/publicadas (calendario).' })
  list(@CurrentUser() user: AuthUser, @Query() query: ListScheduledPostsDto) {
    return this.posts.list(user, query);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.posts.get(user, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Edita legenda/horario antes de publicar.' })
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateScheduledPostDto,
  ) {
    return this.posts.update(user, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancela o que ainda nao foi publicado.' })
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.posts.cancel(user, id);
  }

  @Post(':id/targets/:targetId/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Tenta de novo um destino que falhou.' })
  retry(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('targetId', ParseUUIDPipe) targetId: string,
  ) {
    return this.posts.retryTarget(user, id, targetId);
  }
}
